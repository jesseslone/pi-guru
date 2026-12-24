import { readdirSync, readFileSync, statSync } from "node:fs";
import { posix } from "node:path";
import ts from "typescript";

export interface Found {
	where: string;
	source: string;
	flags: string;
}

const filesIn = (path: string): string[] =>
	statSync(path).isDirectory()
		? readdirSync(path).flatMap((n) => filesIn(posix.join(path, n)))
		: path.endsWith(".ts")
			? [path]
			: [];

/** Every regular expression written in these files, and every place one is put together at run time. */
export function regexesIn(paths: string[]): { written: Found[]; built: string[] } {
	const written: Found[] = [];
	const built: string[] = [];
	for (const file of paths.flatMap(filesIn)) {
		const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
		const visit = (n: ts.Node): void => {
			if (ts.isRegularExpressionLiteral(n)) {
				const end = n.text.lastIndexOf("/");
				const line = source.getLineAndCharacterOfPosition(n.getStart()).line + 1;
				written.push({
					where: `${file}:${line}`,
					source: n.text.slice(1, end),
					flags: n.text.slice(end + 1),
				});
			}
			if (ts.isNewExpression(n) && n.expression.getText() === "RegExp") built.push(file);
			ts.forEachChild(n, visit);
		};
		visit(source);
	}
	return { written, built };
}
