import { defineConfig } from 'tsup';
import pkg from './package.json';

// Each import path in package.json builds from the src file that mirrors its dist path, so a new path is added in package.json only.
const entry = Object.fromEntries(
	Object.values(pkg.exports).map(({ require }) => {
		const out = require.default.slice('./dist/'.length, -'.js'.length);
		return [out, `src/${out}.ts`];
	}),
);

export default defineConfig({ entry, format: ['cjs', 'esm'], dts: true, clean: true });
