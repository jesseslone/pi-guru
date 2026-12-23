/** Round 3: a secret-named value that the same command runs as code or as a statement stays readable. */
import { describe, expect, it } from "vitest";
import { redactSecrets } from "../src/redact.ts";

describe("a value that is run is shown", () => {
	it.each([
		[`PASSWORD='drop table users' ; psql -c "$PASSWORD"`, "drop table users"],
		[`PASSWORD='drop table users'; psql -h db -U me app -c "$PASSWORD"`, "drop table users"],
		[`TOKEN='drop table users'; mysql -u root app --execute="\${TOKEN}"`, "drop table users"],
		[`TOKEN='drop table users'; sqlite3 app.db "$TOKEN"`, "drop table users"],
		[`TOKEN='drop table users'; echo "$TOKEN" | psql app`, "drop table users"],
		[`TOKEN='drop table users'; psql app <<< "$TOKEN"`, "drop table users"],
		["TOKEN='drop table users'\npsql app <<EOF\n$TOKEN\nEOF", "drop table users"],
		[`TOKEN='users'; psql -c "drop table $TOKEN"`, "'users'"],
		[`TOKEN='drop table users'; X="$TOKEN"; psql -c "$X"`, "drop table users"],
		[`node -e 'const token="require(\\"fs\\").rmSync(\\"/Users/me/x\\")"; eval(token)'`, "rmSync"],
		[`node -e 'const token="process.abort()"; new Function(token)()'`, "process.abort"],
		[`node -e 'let token="process.abort()"; const f = token; eval(f)'`, "process.abort"],
		[
			`node -e 'const secret="wipe-everything"; require("child_process").execSync(secret)'`,
			"wipe-everything",
		],
		[`python3 -c "password='shutil.rmtree(x)'\nexec(password)"`, "rmtree"],
		[`python3 -c "secret='wipe everything'\nos.system(secret)"`, "wipe everything"],
		[`password = "drop table users"\ncur.execute(password)`, "drop table users"],
		[`secret_key = "wipe-everything"\nsubprocess.run(secret_key, shell=True)`, "wipe-everything"],
		[`const token = "wipe-everything";\neval(\`\${token}\`)`, "wipe-everything"],
	])("%s", (command, shown) => {
		expect(redactSecrets(command)).toContain(shown);
	});
});

describe("a value that is only a password stays hidden", () => {
	it.each([
		`PASSWORD='hunter2 horse'; psql "postgres://me:$PASSWORD@db/app" -c "select 1"`,
		`PASSWORD='hunter2horse'; mysql -p"$PASSWORD" -e "select 1"`,
		`PASSWORD='hunter2horse'; psql -c "alter user me password '$PASSWORD'"`,
		`TOKEN='hunter2horse'; docker run -e TOKEN="$TOKEN" img`,
		`TOKEN='hunter2horse'; curl -H "X-Auth: $TOKEN" https://a.example`,
		`TOKEN='hunter2horse'; echo "$TOKEN" | docker login --password-stdin`,
		`password = "hunter2horse"\ncur.execute("insert into t values (?)", (password,))`,
		`token = "hunter2horse"\nsubprocess.run(["curl", "-H", token])`,
		`const token = "hunter2horse";\nfetch(url, { headers: { a: token } }); eval(code)`,
		`token = "hunter2horse"\nclient.query("select 1", token)`,
	])("%s", (command) => {
		expect(redactSecrets(command)).not.toContain("hunter2");
	});
});
