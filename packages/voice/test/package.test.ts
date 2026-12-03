import pkg from '../package.json';
import { PACKAGE_NAME, PACKAGE_VERSION } from '../src';

test('the name and version come from package.json', () => {
	expect(PACKAGE_NAME).toBe(pkg.name);
	expect(PACKAGE_VERSION).toBe(pkg.version);
});

// Projects on TypeScript's node10 resolution, our backend included, ignore `exports` and find types only through these fields.
test('every import path has types for node10 resolution', () => {
	const typesVersions: Record<string, string[]> = pkg.typesVersions['*'];
	for (const [path, { require }] of Object.entries(pkg.exports)) {
		if (path === '.') {
			expect([pkg.main, pkg.types]).toEqual([require.default, require.types]);
		} else {
			expect(typesVersions[path.slice('./'.length)]).toEqual([require.types]);
		}
	}
});
