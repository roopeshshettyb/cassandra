import { WebSocketGateway, OnGatewayConnection, OnGatewayDisconnect } from '@nestjs/websockets';
import { Injectable } from '@nestjs/common';
import { createAgent, Agent, Chat as AgentChat, Storage, Tool, TurnContext } from '@cassandra/voice';
import { openRouter } from '@cassandra/voice/openrouter';
import { ReservationService } from './reservation.service';
import { ChatService } from '../chat/chat.service';
import { Chat } from '../chat/chat.model';
import { buildReservationPrompt } from '../chat/chat-prompt.builder';
import { MessagesService } from '../messages/messages.service';
import { MessageRole } from '../messages/message.model';
import { RestaurantService } from '../restaurant/restaurant.service';
import { CacheService } from '../common/cache/cache.service';
import { ConstantsService } from '../common/constants/constants.service';
import { LoggerService } from '../common/logger.service';
import { CostsService } from '../costs/costs.service';
import { CostType } from '../costs/costs.model';
import { LlmEvalService } from '../llm-eval/llm-eval.service';
import { EvalDimension } from '../llm-eval/llm-eval.model';
import { createReservationTools } from '../langgraph/reservation.tools';
import { AgentToolContext } from '../langgraph/langgraph-tools.context';

/** Who a reservation socket is: no account, only the hotel the page was opened for. */
interface ReservationCtx {
  hotelId: number;
  publicHotel: Record<string, unknown> | null;
}

/**
 * Public, unauthenticated chat for people enquiring about a stay, run by the
 * numa-ai agent. This gateway resolves the hotel and the signed token, then
 * passes events through; the agent runs the turn, the note-taker, the limits
 * and the language. The voice line still runs on ChatLlmService.
 */
@WebSocketGateway({ cors: true, namespace: '/reservation' })
@Injectable()
export class ReservationGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly agent: Agent<ReservationCtx>;

  constructor(
    private readonly reservationService: ReservationService,
    private readonly chatService: ChatService,
    private readonly messagesService: MessagesService,
    private readonly restaurantService: RestaurantService,
    private readonly cacheService: CacheService,
    private readonly costsService: CostsService,
    private readonly llmEvalService: LlmEvalService,
    private readonly constantsService: ConstantsService,
    private readonly logger: LoggerService,
  ) {
    const strings = constantsService.public;
    const { RESERVATION: cfg, LLM: llm } = constantsService.private;
    const prompt = (ctx: ReservationCtx, turn: TurnContext) => {
      const history: any = turn.history;
      return buildReservationPrompt(history, turn.message, strings.APP_NAME, ctx.publicHotel, false, turn.language, turn.notes, cfg.ENQUIRY_REQUIRED_NOTES);
    };
    this.agent = createAgent<ReservationCtx>({
      llm: openRouter({ apiKey: llm.OPENROUTER.API_KEY, model: llm.TEXT_MODEL, baseUrl: llm.OPENROUTER.BASE_URL, routing: llm.OPENROUTER.PROVIDER, maxOutputTokens: cfg.MAX_OUTPUT_TOKENS }),
      // Every system part; the agent appends the caller's message, which the builder puts last.
      prompt: (ctx, turn: TurnContext) =>
        prompt(ctx, turn)
          .messages.slice(0, -1)
          .map((message) => message.content),
      tools: this.tools('reply'),
      maxToolCalls: cfg.MAX_TOOL_CALLS_PER_TURN,
      stopAfterSpokenToolCall: true,
      silenceNudge: strings.RESERVATION_REPLY_NUDGE,
      afterTurn: {
        model: llm.RESERVATION_NOTES.MODEL,
        prompt: (ctx, turn) => {
          const messages: any = prompt(ctx, turn).scribePrompt(turn.reply);
          return messages;
        },
        tools: this.tools('scribe'),
      },
      memory: { historyLimit: cfg.HISTORY_MESSAGE_LIMIT },
      limits: {
        maxMessageLength: cfg.MAX_MESSAGE_LENGTH,
        maxMessagesPerSession: cfg.MAX_MESSAGES_PER_SESSION,
        maxMessagesPerIp: cfg.MAX_MESSAGES_PER_IP_PER_WINDOW,
        ipWindowMinutes: cfg.IP_WINDOW_MINUTES,
      },
      // The page matches these texts to decide which errors end the chat.
      messages: {
        messageRequired: strings.ERROR_RESERVATION_MESSAGE_REQUIRED,
        maxMessageLength: strings.ERROR_RESERVATION_MESSAGE_TOO_LONG,
        maxMessagesPerSession: strings.ERROR_RESERVATION_SESSION_ENDED,
        maxMessagesPerIp: strings.ERROR_RESERVATION_RATE_LIMITED,
        messageFailed: strings.ERROR_RESERVATION_MESSAGE_FAILED,
        setupFailed: strings.ERROR_RESERVATION_SETUP_FAILED,
      },
      storage: this.storage(),
      eval: llm.EVAL.ENABLED ? { sampleRate: llm.EVAL.SAMPLE_RATE, judgeModel: llm.TEXT_MODEL } : undefined,
      onUsage: async (usage) => {
        if (usage.kind !== 'llm') return;
        const notes = llm.RESERVATION_NOTES;
        await this.costsService.recordLlmCost({
          type: usage.purpose === 'eval' ? CostType.LLM_EVAL : CostType.LLM_CHAT,
          usage: { promptTokens: usage.inputTokens, completionTokens: usage.outputTokens, totalTokens: usage.inputTokens + usage.outputTokens },
          bookingId: null,
          hotelId: usage.ctx.hotelId,
          accountId: null,
          role: null,
          chatId: usage.chatId === null ? null : Number(usage.chatId),
          messageId: usage.messageId === null ? null : Number(usage.messageId),
          model: usage.purpose === 'afterTurn' ? { name: notes.MODEL, inputPricePer1K: notes.INPUT_PRICE_PER_1K, outputPricePer1K: notes.OUTPUT_PRICE_PER_1K } : undefined,
        });
      },
      onEval: (result) =>
        this.llmEvalService.saveVerdict({
          chatId: Number(result.chatId),
          messageId: result.messageId === null ? null : Number(result.messageId),
          dimension: result.dimension as EvalDimension,
          passed: result.passed,
          reasoning: result.reasoning,
          judgeModel: result.judgeModel,
        }),
      onError: ({ error, stage, chatId }) => this.logger.error({ error, serviceName: ReservationGateway.name, actionName: `${stage} chatId=${chatId}` }),
    });
  }

  async handleConnection(client: any) {
    // Nothing the client sends while the hotel is looked up is lost.
    const early: [string, unknown][] = [];
    client.onAny((event: string, data: unknown) => (client.agentSession ? client.agentSession.receive(event, data) : early.push([event, data])));
    const opened = await this.reservationService.open(client);
    if (!opened || client.disconnected) {
      return;
    }
    const { publicHotel } = opened;
    const token = (chatId: number) => this.reservationService.issueSessionToken(chatId);
    client.agentSession = this.agent.connect({
      ctx: { hotelId: opened.hotel.id, publicHotel },
      chatId: opened.chat ? opened.chat.id : null,
      ip: this.reservationService.clientIp(client),
      // The page also needs the hotel for its header, and a signed token to resume after a refresh.
      send: (event: string, data: any) => {
        if (event === 'ready') data = { ...data, hotel: publicHotel, sessionToken: data.chatId === null ? null : token(data.chatId) };
        if (event === 'session') data = { ...data, sessionToken: token(data.chatId) };
        client.emit(event, data);
      },
    });
    for (const [event, data] of early) client.agentSession.receive(event, data);
  }

  handleDisconnect(client: any) {
    client.agentSession?.close();
  }

  /**
   * The reservation tools the voice line also uses, rebuilt around each call's
   * turn. The agent enforces the per-turn budget, so their own guard never trips.
   */
  private tools(kind: 'reply' | 'scribe'): Tool<ReservationCtx>[] {
    const build = (ctx: AgentToolContext) => createReservationTools(ctx, this.restaurantService, this.constantsService, this.messagesService)[kind];
    return build({ account: null, bookingId: null, chatId: 0, hotel: null, booking: null }).map((template) => {
      const schema: any = template.schema;
      return {
        name: template.name,
        description: template.description,
        schema,
        run: (args, ctx, turn) =>
          build({
            account: null,
            hotelId: ctx.hotelId,
            bookingId: null,
            chatId: Number(turn.chatId),
            hotel: ctx.publicHotel,
            booking: null,
            languageCode: turn.language,
            sourceMessageId: Number(turn.messageId),
            sourceText: turn.message,
          })
            .find((candidate) => candidate.name === template.name)
            .invoke(args),
      };
    });
  }

  /** Reservation chats on the backend's tables. There is no chat list and no summary on this line. */
  private storage(): Storage<ReservationCtx> {
    const asChat = (chat: Chat | null): AgentChat | null => chat && { id: chat.id, title: chat.chatName || null, language: chat.languageCode ?? null };
    return {
      saveChat: async (ctx) => (await this.chatService.createReservationChat(ctx.hotelId)).id,
      // The token only names a chat; this keeps it to the hotel the page was opened for.
      readChat: async (chatId, ctx) => asChat(await this.chatService.findReservationChat(Number(chatId), ctx.hotelId)),
      readChats: () => [],
      updateChat: async (chatId, changes) => {
        if (changes.language !== undefined) await this.chatService.updateLanguageCode(Number(chatId), changes.language);
      },
      saveMessage: async (chatId, message) => {
        const toolCalls: any = message.toolCalls ?? undefined;
        const role = message.role === 'user' ? MessageRole.USER : MessageRole.ASSISTANT;
        return (await this.messagesService.create(Number(chatId), role, message.content, toolCalls)).id;
      },
      updateMessage: (messageId, { toolCalls }) => {
        const records: any = toolCalls;
        return this.messagesService.updateToolCalls(Number(messageId), records);
      },
      readMessages: async (chatId, query) => {
        const rows: any =
          'limit' in query ? await this.messagesService.findRecentByChatId(Number(chatId), query.limit) : await this.messagesService.findByChatIdAfterId(Number(chatId), Number(query.afterId ?? 0));
        return rows;
      },
      saveSummary: () => {
        throw new Error('Reservation chats keep no summary');
      },
      readSummary: () => null,
      saveNote: async (chatId, note, ctx) => {
        await this.messagesService.createNote({
          chatId: Number(chatId),
          hotelId: ctx.hotelId,
          sourceMessageId: note.sourceMessageId === null ? null : Number(note.sourceMessageId),
          subject: note.subject || null,
          content: note.content,
        });
      },
      readNotes: async (chatId, limit) =>
        (await this.messagesService.currentNotesByChatId(Number(chatId), limit)).map((note) => ({ subject: note.subject ?? '', content: note.content, sourceMessageId: note.sourceMessageId })),
      // The cache counts in minutes; null is never expiring.
      saveCache: (key, value, ttlSeconds) => this.cacheService.set(key, value, ttlSeconds === null ? Infinity : ttlSeconds / 60),
      readCache: (key) => this.cacheService.get<string>(key),
      deleteCache: (key) => {
        this.cacheService.delete(key);
      },
    };
  }
}
