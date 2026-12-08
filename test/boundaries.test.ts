import { readdirSync, readFileSync } from 'fs';
import { dirname, join, relative, resolve, sep } from 'path';

// The import rules a linter would hold, kept as a test so `npm test` enforces them without a lint setup.
const src = resolve(__dirname, '../src');
const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => join(src, f));

const importsOf = (file: string) =>
	[...readFileSync(file, 'utf8').matchAll(/(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);

const inside = (file: string, folder: string) => relative(src, file) === folder || relative(src, file).startsWith(folder + sep);
const target = (file: string, spec: string) => resolve(dirname(file), spec);

test.each(files.map((f) => [relative(src, f), f]))('%s keeps to the import rules', (_, file) => {
	for (const spec of importsOf(file)) {
		expect(spec).not.toMatch(/^@nestjs\/|^sequelize|(^|\/)backend\//);
		if (!spec.startsWith('.')) continue;
		if (inside(file, 'providers')) {
			// Inside its own vendor folder, the shared types, helpers or defaults: never another provider or the core.
			const own = relative(src, file).split(sep).slice(0, 2).join(sep);
			const to = target(file, spec);
			expect(inside(to, own) || inside(to, 'types') || inside(to, 'shared') || inside(to, 'constants')).toBe(true);
		} else {
			expect(inside(target(file, spec), 'providers')).toBe(false);
		}
	}
});
