/**
 * Code in a language with no parser here (Ruby, Perl, PHP, Go, awk, …), read by its text.
 * Comments are skipped, commands it runs are followed when they are plain strings, and a network call
 * with no readable target in the same statement is unknown.
 */

import { AFTER_URL, trimEnd } from "../../linear.ts";
import { readHost } from "../../sites/normalize.ts";
import { LineIndex } from "../budget.ts";
import type { CodeSink } from "./analyze.ts";
import { isReferenceUrl, URL_IN_TEXT } from "./urls.ts";

/** A call that connects, in the common libraries of these languages. */
const NETWORK_CALL =
	/\b(?:Net::(?:HTTP|FTP|SMTP|SSH|SCP)|TCPSocket|UDPSocket|Socket\.tcp|OpenURI|URI\.open|HTTParty|Faraday|RestClient|Excon|Typhoeus|LWP::|HTTP::Tiny|IO::Socket|Net::\w+->new|Mojo::UserAgent|curl_(?:init|exec|setopt)|(?:java\.net\.)?(?:Server)?Socket\s*\(|DatagramSocket|fsockopen|pfsockopen|stream_socket_client|GuzzleHttp|SoapClient|http\.(?:Get|Post|PostForm|Head|NewRequest\w*|DefaultClient)|net\.(?:Dial\w*|Lookup\w+|Resolve\w+)|reqwest::|hyper::|ureq::|TcpStream::connect|UdpSocket::bind|HttpClient|URLSession|HttpURLConnection|openStream|socket\.http|http\.request|download\.file|httr::|Invoke-WebRequest)|\/inet[46]?\/(?:tcp|udp)\//g;
const HOST_CALL =
	/\b(?:(?<!Server)Socket|InetSocketAddress|InetAddress\.getByName|TCPSocket\.(?:new|open)|fsockopen|net\.Dial\w*)\s*\(\s*(?:"(?:tcp|udp)[46]?"\s*,\s*)?["']([^"'\s]+)["']/g;
/** Functions that read a file, or a URL when given one. */
const MAYBE_NETWORK =
	/\b(?:file_get_contents|fopen|copy|readfile|open)\s*(?:\(\s*)?(["'])((?:https?|ftp):\/\/[^"']*)\1/g;
const RUNS =
	/\b(?:system|exec|shell_exec|passthru|popen|proc_open|spawn|Open3\.\w+|exec\.Command|Command::new|os\.execute|io\.popen|qx|do shell script|IO\.popen)\s*(?:\(\s*)?(?:(["'])((?:\\.|(?!\1)[^\\\n]){0,4000})\1)?/g;

/** Functions that load another file, by its name in quotes. What stands between may build a path onto it. */
const LOADS =
	/\b(require_relative|require_once|include_once|require|include|load|dofile|loadfile|source|autoload|import|part|eval_file|require_file|eval|instance_eval|class_eval|module_eval|do(?=\s{0,9}["']))\b((?:\s{0,9}\(\s{0,40})?[^\n"']{0,80}(?:["'][^"'\n]{0,40}["'][^\n"'\w;]{1,20}){0,3})["']([^"'\n]{1,300})["']/g;
/** The folder of the file itself, as Ruby, Perl and PHP write it. */
const OWN_FOLDER = /__DIR__|__dir__|__FILE__|\$Bin\b/;
const PERL_MODULE = /^[ \t]*(?:use|require)[ \t]+([A-Z]\w*(?:::\w+)*)[ \t]*[;({'"q]/gm;
const SEARCHES =
	/\buse[ \t]+lib[ \t]+["']([^"'\n]{1,200})["']|(?:\$LOAD_PATH|\$:)(?:\.unshift|\.push|[ \t]*<<)[^"'\n]{0,80}["']([^"'\n]{1,200})["']/g;
const BUILT_NAME =
	/\b(?:require|include)(?:_once)?[ \t]{0,9}\(?[ \t]{0,9}\$\w|\b(?:require|require_relative|load)[ \t]{1,9}[a-z_]\w{0,60}[ \t]{0,9}(?:[};)\n]|$)/;
/** Languages in which `use A::B` is something else. */
const NOT_PERL = /\.(?:rs|php|rb|go|java|kts?|swift|lua|R|jl|awk)$/i;

/** The files of the project it loads. */
function readLoads(code: string, sink: CodeSink, lineAt: (at: number) => number): void {
	for (const m of code.matchAll(SEARCHES)) sink.importRoot(m[1] ?? m[2], lineAt(m.index));
	for (const m of code.matchAll(LOADS)) {
		if (sink.budget.spent()) return;
		const [, word, between, last] = m;
		// `File.join(__dir__, 'lib', 'y')`, `'inc/' . 'y.php'`: the parts before the last one, too.
		const own = OWN_FOLDER.test(between);
		let path = "";
		let end = 0;
		const parts = [...between.matchAll(/["']([^"'\n]{0,40})["']/g)];
		for (const p of parts) {
			if (path !== "") path += /^\s*[.+]\s*$/.test(between.slice(end, p.index)) ? "" : "/";
			path += p[1];
			end = p.index + p[0].length;
		}
		if (path !== "") path += /^\s*[.+]\s*$/.test(between.slice(end)) ? "" : "/";
		path += last;
		const name = own ? `./${path.replace(/^\/+/, "")}` : path;
		if (/#\{|\$\w|\$\{/.test(name)) sink.note("a file it loads under a name built at run time");
		else
			sink.loads(
				name,
				own || /_|^include$/.test(word) || /^\.{1,2}\//.test(name) || /\.php$/.test(sink.script ?? ""),
				lineAt(m.index),
			);
	}
	if (BUILT_NAME.test(code)) sink.note("a file it loads under a name built at run time");
	if (!NOT_PERL.test(sink.script ?? ""))
		for (const m of code.matchAll(PERL_MODULE)) sink.loads(m[1], false, lineAt(m.index));
}

export function readOther(source: string, sink: CodeSink): void {
	const lines = new LineIndex(source);
	const code = source.replace(/(^|\n)[ \t]*(?:#(?!\{)|\/\/|--(?=\s)|\*)[^\n]*/g, (m) =>
		m.replace(/[^\n]/g, " "),
	);
	readLoads(code, sink, (at) => lines.lineAt(at));
	const urls = new Set<number>();
	// `new Socket("host", 80)`: a bare host in a call that connects.
	for (const m of code.matchAll(HOST_CALL)) {
		sink.target(m[1], "a socket", lines.lineAt(m.index));
		urls.add(lines.lineAt(m.index));
	}
	for (const m of code.matchAll(URL_IN_TEXT)) {
		if (sink.budget.spent()) return;
		const url = trimEnd(m[0], AFTER_URL);
		if (isReferenceUrl(url)) continue;
		const line = lines.lineAt(m.index);
		if (/#\{|\$[\w{(]|%s/.test(url.replace(/^([a-z][\w+.-]*:\/\/[^/?#]*).*/is, "$1")))
			sink.unknown("a URL is built at run time", line);
		else if (readHost(url).kind !== "none") sink.target(url, "a URL", line);
		urls.add(line);
	}
	for (const m of code.matchAll(NETWORK_CALL)) {
		if (sink.budget.spent()) return;
		const line = lines.lineAt(m.index);
		if (!urls.has(line)) sink.unknown(`${m[0]} connects to a target that can't be read`, line);
	}
	for (const m of code.matchAll(MAYBE_NETWORK)) sink.target(m[2], "a URL", lines.lineAt(m.index));
	for (const m of code.matchAll(RUNS)) {
		if (sink.budget.spent()) return;
		const line = lines.lineAt(m.index);
		if (m[2] !== undefined) sink.shell(m[2].replace(/\\(["'])/g, "$1"), line, { env: [] });
		else if (/\(\s*$/.test(m[0]) || /^(?:qx|system|exec)/.test(m[0]))
			sink.unknown("it runs a command built at run time", line);
	}
	// Backticks run a command in Ruby, Perl and PHP.
	for (const m of code.matchAll(/`([^`\n]{1,2000})`/g))
		sink.shell(m[1].replace(/#\{[^#}]*\}|\$\w+/g, "\uE000"), lines.lineAt(m.index), { env: [] });
}
