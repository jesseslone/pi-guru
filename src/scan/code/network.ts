/**
 * What the common Python and JavaScript libraries do with their arguments: which call
 * connects, and which argument says where. Keyed by module; each rule matches the rest of the path, with
 * `()` after a call, so `requests.Session().get` is `requests` + `.Session().get`.
 */

export type Rule =
	/** Argument `at` (or any of `names`) is a URL, host, address pair, or options object naming one. */
	| { do: "connect"; at: number; names?: string[]; missing?: "ok" | "unknown"; label?: string }
	/** The last text argument is the host: `socket.send(message, port, host)`. */
	| { do: "connect-last" }
	/** Builds a client. A base address among these arguments is a target; later calls go through it. */
	| { do: "client"; names: string[]; at?: number; missing?: string }
	/** Talks to one provider unless told otherwise. */
	| { do: "provider"; host: string; names: string[] }
	/** Reads a file, or a URL when given one. */
	| { do: "maybe"; at: number; names?: string[] }
	/** Runs shell text, or an argument list. */
	| { do: "shell"; at: number }
	| { do: "spawn"; at: number; names?: string[]; list?: number }
	/** Every argument is one word of the command. */
	| { do: "spawn-all"; from: number }
	/** Runs code: a string of it, or a file. */
	| { do: "code"; at: number }
	| { do: "file"; at: number }
	/** Connects, or may, somewhere that can't be read from the call. */
	| { do: "unknown"; why: string }
	| { do: "safe" };

type Table = Record<string, [RegExp, Rule][]>;

const safe: Rule = { do: "safe" };
const connect = (at: number, ...names: string[]): Rule => ({ do: "connect", at, names });
const VERBS = "(?:get|post|put|patch|delete|head|options|del)";
const re = (source: string) => new RegExp(`^${source}$`);
const provider = (host: string, ...names: string[]): [RegExp, Rule][] => [
	[/^\.(?:\w*(?:Error|Exception|Warning)|types\b.*|__version__|exceptions?\b.*|errors?\b.*)$/, safe],
	[
		/^/,
		{
			do: "provider",
			host,
			names: ["base_url", "baseURL", "endpoint_url", "endpoint", "api_base", "host", ...names],
		},
	],
];
const database = (names: string[]): [RegExp, Rule][] => [
	[
		/^\.(?:connect|createConnection|createPool|createPoolCluster|create_pool|ConnectionPool|Connection|Pool|Client|MongoClient|AsyncIOMotorClient|Redis|StrictRedis|from_url|Cluster|createClient|connector\.connect|connector\.pooling\.\w+|createCluster|pool\.\w*ConnectionPool)$/,
		{ do: "client", at: 0, names, missing: "localhost" },
	],
	[/^$/, { do: "client", at: 0, names, missing: "localhost" }],
	[/^/, safe],
];
const DB_NAMES = [
	"host",
	"hostname",
	"server",
	"dsn",
	"conninfo",
	"url",
	"uri",
	"connectionString",
	"connection_string",
	"host_name",
	"unix_socket_dir",
];

export const PYTHON: Table = {
	requests: [
		[re(`\\.(?:api\\.)?${VERBS}`), connect(0, "url")],
		[re("\\.(?:api\\.)?request|\\.Request"), connect(1, "url")],
		[re(`\\.(?:sessions\\.)?[sS]ession\\(\\)\\.${VERBS}`), connect(0, "url")],
		[re("\\.(?:sessions\\.)?[sS]ession\\(\\)\\.request"), connect(1, "url")],
		[/^\.(?:sessions\.)?[sS]ession(?:\(\)(?:\.\w+(?:\.\w+)?(?:\(\))?)?)?$/, safe],
		[
			/^\.(?:exceptions|adapters|auth|codes|packages|utils|structures|cookies|status_codes|compat|models|certs)\b|^\.(?:\w*(?:Error|Exception|Timeout|Redirects|Response|URL)|__(?:version|name|file|doc)__)$/,
			safe,
		],
	],
	httpx: [
		[re(`\\.${VERBS}`), connect(0, "url")],
		[re("\\.(?:request|stream|Request)"), connect(1, "url")],
		[re("\\.(?:Async)?Client"), { do: "client", names: ["base_url", "proxy", "proxies"] }],
		[re(`\\.(?:Async)?Client\\(\\)\\.${VERBS}`), connect(0, "url")],
		[re("\\.(?:Async)?Client\\(\\)\\.(?:request|stream|build_request)"), connect(1, "url")],
		[/^\.(?:Async)?Client\(\)(?:\.\w+(?:\.\w+)?(?:\(\))?)?$/, safe],
		[/^\.(?:__version__|_\w+Error|codes\b|[A-Z]\w*)/, safe],
	],
	aiohttp: [
		[re("\\.ClientSession"), { do: "client", at: 0, names: ["base_url"] }],
		[re(`\\.ClientSession\\(\\)\\.(?:${VERBS.slice(3, -1)}|ws_connect)`), connect(0, "url")],
		[re("\\.ClientSession\\(\\)\\.request|\\.request"), connect(1, "url")],
		[/^\.ClientSession\(\)(?:\.\w+(?:\(\))?)?$/, safe],
		[/^\.(?:web|hdrs|[A-Z])/, safe],
	],
	urllib: [
		[/^\.request\.(?:urlopen|urlretrieve|Request)$/, connect(0, "url", "fullurl")],
		[/^\.request\.(?:build_opener|OpenerDirector)\(\)\.open$/, connect(0, "fullurl")],
		[/^\.request\.ProxyHandler$/, { do: "client", at: 0, names: ["proxies"] }],
		[
			/^\.request\.(?:build_opener|OpenerDirector)(?:\(\)(?:\.\w+)?)?$|^\.request\.(?:install_opener|quote|unquote|pathname2url|url2pathname|parse_http_list|[A-Z]\w*Handler|HTTPPassword\w*|Request\(\).*)/,
			safe,
		],
		[/^\.robotparser\.RobotFileParser$/, connect(0, "url")],
		[/^\.(?:parse|error|response|robotparser)\b/, safe],
	],
	urllib2: [[/^\.(?:urlopen|Request)$/, connect(0, "url")]],
	urllib3: [
		[/^\.(?:PoolManager|ProxyManager)$/, { do: "client", names: ["proxy_url"] }],
		[
			/^\.(?:PoolManager\(\)|ProxyManager\(\))\.(?:request|urlopen|request_encode_\w+)$|^\.request$/,
			connect(1, "url"),
		],
		[/^\.(?:connectionpool\.)?HTTPS?ConnectionPool$/, connect(0, "host")],
		[
			/^\.(?:PoolManager|ProxyManager|HTTPS?ConnectionPool)\(\)(?:\.\w+(?:\(\))?)?$|^\.(?:exceptions|util|disable_warnings|Retry|Timeout|response|fields|filepost|HTTPResponse|__\w+__)\b/,
			safe,
		],
	],
	http: [
		[/^\.client\.HTTPS?Connection$/, connect(0, "host")],
		[/^\.(?:server|cookies|cookiejar|HTTP|client\.(?:[A-Z]|responses))/, safe],
	],
	socket: [
		[/^\.create_connection$/, connect(0, "address")],
		[
			/^\.(?:getaddrinfo|gethostbyname|gethostbyname_ex|gethostbyaddr|getfqdn)$/,
			{ do: "connect", at: 0, names: ["host"], missing: "ok" },
		],
		[/^\.(?:socket|fromfd|socketpair|create_server)\(\)\.connect(?:_ex)?$/, connect(0)],
		[/^\.socket\(\)\.sendto$/, { do: "connect-last" }],
		[
			/^\.(?:socket|create_connection|create_server|fromfd|socketpair)(?:\(\)(?:\.\w+(?:\(\))?)?)?$|^\.(?:[A-Z]|gethostname|inet_|ntoh|hton|timeout|error|gaierror|herror|setdefaulttimeout|getdefaulttimeout|has_|if_name|getservby|getprotoby)/,
			safe,
		],
	],
	smtplib: [
		[/^\.(?:SMTP|SMTP_SSL|LMTP)$/, { do: "connect", at: 0, names: ["host"], missing: "ok" }],
		[/^\.(?:SMTP|SMTP_SSL|LMTP)\(\)\.connect$/, connect(0, "host")],
		[
			/^\.(?:SMTP|SMTP_SSL|LMTP)\(\)(?:\.\w+(?:\(\))?)?$|^\.SMTP\w*(?:Error|Exception|Refused|Disconnected)$/,
			safe,
		],
	],
	ftplib: [
		[/^\.(?:FTP|FTP_TLS)$/, { do: "connect", at: 0, names: ["host"], missing: "ok" }],
		[/^\.(?:FTP|FTP_TLS)\(\)\.connect$/, connect(0, "host")],
		[/^\.(?:FTP|FTP_TLS)\(\)(?:\.\w+(?:\(\))?)?$|^\.(?:error_\w+|all_errors)$/, safe],
	],
	telnetlib: [
		[/^\.Telnet$/, connect(0, "host")],
		[/^\.Telnet\(\)/, safe],
	],
	imaplib: [
		[/^\.IMAP4(?:_SSL|_stream)?$/, { do: "connect", at: 0, names: ["host"], missing: "ok" }],
		[/^\.IMAP4\w*\(\)|^\.IMAP4\.\w+$|^\.[a-zA-Z0-9_]+$/, safe],
	],
	poplib: [
		[/^\.POP3(?:_SSL)?$/, connect(0, "host")],
		[/^\.(?:POP3\w*\(\)|error_proto)/, safe],
	],
	xmlrpc: [
		[/^\.client\.ServerProxy$/, connect(0, "uri")],
		[/^\.(?:client\.(?:ServerProxy\(\)|[A-Z]|dumps|loads)|server)/, safe],
	],
	webbrowser: [
		[/^\.(?:get\(\)\.)?open(?:_new|_new_tab)?$/, connect(0, "url")],
		[/^\./, safe],
	],
	paramiko: [
		[/^\.(?:client\.)?SSHClient\(\)\.connect$/, connect(0, "hostname")],
		[/^\.Transport$/, connect(0, "sock")],
		[
			/^\.(?:SSHClient|Transport|SFTPClient)(?:\(\).*|\.from_transport.*)?$|^\.(?:[A-Z]|util|ssh_exception|client|rsakey|config)/,
			safe,
		],
	],
	pysftp: [
		[/^\.Connection$/, connect(0, "host")],
		[/^\./, safe],
	],
	fabric: [
		[/^\.Connection$/, connect(0, "host")],
		[/^\.Connection\(\)/, safe],
	],
	websockets: [
		[/^\.(?:(?:sync|asyncio|legacy)\.client\.)?connect$/, connect(0, "uri")],
		[/^\.(?:connect\(\)|exceptions|serve|server|asyncio\.server|sync\.server|[A-Z])/, safe],
	],
	websocket: [
		[/^\.(?:create_connection|WebSocketApp)$/, connect(0, "url")],
		[/^\.WebSocket\(\)\.connect$/, connect(0, "url")],
		[
			/^\.(?:create_connection|WebSocketApp|WebSocket)\(\)|^\.(?:WebSocket$|enableTrace|_|\w*Exception)/,
			safe,
		],
	],
	socketio: [
		[/^\.(?:Simple|Async)*Client\(\)\.connect$/, connect(0, "url")],
		[/^\./, safe],
	],
	pycurl: [[/^/, { do: "unknown", why: "pycurl connects to a URL set through options" }]],
	grpc: [
		[/^\.(?:aio\.)?(?:in)?secure_channel$/, connect(0, "target")],
		[/^\./, safe],
	],
	wget: [
		[/^\.download$/, connect(0, "url")],
		[/^\./, safe],
	],
	gdown: [[/^/, { do: "provider", host: "drive.google.com", names: [] }]],
	feedparser: [
		[/^\.parse$/, connect(0)],
		[/^\./, safe],
	],
	yt_dlp: [
		[/^\.YoutubeDL$|^\.utils\b/, safe],
		[/^\.YoutubeDL\(\)\.(?:download|extract_info)$/, connect(0)],
		[/^\./, safe],
	],
	pandas: [
		[
			/^\.read_(?:csv|json|html|excel|parquet|table|xml|fwf|pickle|feather|stata|sas)$/,
			{ do: "maybe", at: 0, names: ["filepath_or_buffer", "path_or_buf", "io", "path"] },
		],
		[/^/, safe],
	],
	polars: [
		[/^\.(?:read|scan)_(?:csv|parquet|json|ndjson|ipc)$/, { do: "maybe", at: 0, names: ["source"] }],
		[/^/, safe],
	],
	psycopg2: database(DB_NAMES),
	psycopg: database(DB_NAMES),
	asyncpg: database(DB_NAMES),
	pymysql: database(DB_NAMES),
	MySQLdb: database(DB_NAMES),
	aiomysql: database(DB_NAMES),
	mysql: database(DB_NAMES),
	pymongo: database(DB_NAMES),
	motor: database(DB_NAMES),
	redis: database(DB_NAMES),
	sqlalchemy: [
		[/^\.(?:ext\.asyncio\.)?create_(?:async_)?engine$/, { do: "client", at: 0, names: ["url"] }],
		[/^/, safe],
	],
	boto3: provider("amazonaws.com"),
	aioboto3: provider("amazonaws.com"),
	botocore: [[/^\.(?:exceptions|config|client|errorfactory)\b/, safe], ...provider("amazonaws.com")],
	s3fs: provider("amazonaws.com"),
	openai: provider("api.openai.com"),
	anthropic: provider("api.anthropic.com"),
	stripe: provider("api.stripe.com"),
	huggingface_hub: provider("huggingface.co"),
	slack_sdk: provider("slack.com"),
	twilio: provider("api.twilio.com"),
	sendgrid: provider("api.sendgrid.com"),
	github: provider("api.github.com"),
	tweepy: provider("api.twitter.com"),
	dropbox: provider("api.dropboxapi.com"),
	telegram: provider("api.telegram.org"),
	discord: provider("discord.com"),
	notion_client: provider("api.notion.com"),
	cohere: provider("api.cohere.com"),
	groq: provider("api.groq.com"),
	mistralai: provider("api.mistral.ai"),
	replicate: provider("api.replicate.com"),
	googleapiclient: provider("googleapis.com"),
	google: [
		[/^\.(?:cloud\.\w|generativeai|genai)/, { do: "provider", host: "googleapis.com", names: ["endpoint"] }],
		[/^/, safe],
	],
	azure: provider("azure.com", "account_url", "vault_url"),
	sentry_sdk: [
		[/^\.init$/, { do: "client", at: 0, names: ["dsn"] }],
		[/^/, safe],
	],
	gitlab: [
		[/^\.Gitlab$/, { do: "client", at: 0, names: ["url"], missing: "gitlab.com" }],
		[/^/, safe],
	],

	subprocess: [
		[/^\.(?:run|call|Popen|check_output|check_call)$/, { do: "spawn", at: 0, names: ["args"] }],
		[/^\.(?:getoutput|getstatusoutput)$/, { do: "shell", at: 0 }],
		[
			/^\.(?:run|call|Popen|check_output|check_call|getoutput|getstatusoutput)\(\)|^\.(?:[A-Z]\w*|list2cmdline)$/,
			safe,
		],
	],
	os: [
		[/^\.(?:system|popen)$/, { do: "shell", at: 0 }],
		[/^\.(?:execl|execle|execlp|execlpe)$/, { do: "spawn-all", from: 1 }],
		[/^\.(?:execv|execve|execvp|execvpe|posix_spawn|posix_spawnp)$/, { do: "spawn", at: 1 }],
		[/^\.(?:spawnl|spawnle|spawnlp|spawnlpe)$/, { do: "spawn-all", from: 2 }],
		[/^\.(?:spawnv|spawnve|spawnvp|spawnvpe)$/, { do: "spawn", at: 2 }],
		[/^\.startfile$/, connect(0)],
	],
	commands: [[/^\.(?:getoutput|getstatusoutput)$/, { do: "shell", at: 0 }]],
	pty: [[/^\.spawn$/, { do: "spawn", at: 0 }]],
	pexpect: [[/^\.(?:spawn|run|spawnu)$/, { do: "shell", at: 0 }]],
	asyncio: [
		[/^\.(?:subprocess\.)?create_subprocess_shell$/, { do: "shell", at: 0 }],
		[/^\.(?:subprocess\.)?create_subprocess_exec$/, { do: "spawn-all", from: 0 }],
		[/^\.open_connection$/, { do: "connect", at: 0, names: ["host"] }],
	],
	runpy: [
		[/^\.run_path$/, { do: "file", at: 0 }],
		[/^\.run_module$/, { do: "unknown", why: "it runs another module" }],
	],
	importlib: [
		[/^\.import_module$/, { do: "unknown", why: "it imports a module whose name is built at run time" }],
		[/^\.util\.spec_from_file_location$/, { do: "file", at: 1 }],
	],
	builtins: [
		[/^\.(?:eval|exec)$/, { do: "code", at: 0 }],
		[/^\.execfile$/, { do: "file", at: 0 }],
		[/^\.__import__$/, { do: "unknown", why: "it imports a module whose name is built at run time" }],
	],
};

const CALLABLE_CLIENT = (create: string): [RegExp, Rule][] => [
	[/^$/, connect(0)],
	[re(`\\.(?:${VERBS.slice(3, -1)}|stream|paginate)`), connect(0)],
	[re("\\.request"), connect(0)],
	[
		re(`\\.(?:${create})`),
		{ do: "client", at: 0, names: ["baseURL", "prefixUrl", "baseUrl", "url", "proxy"] },
	],
	[re(`\\.(?:${create})\\(\\)(?:\\.(?:${VERBS.slice(3, -1)}|request))?`), connect(0)],
	[
		/^\.(?:defaults|interceptors|isAxiosError|isCancel|CancelToken|AxiosError|AxiosHeaders|all|spread|HTTPError|TimeoutError|Options|jar|\w*Error)\b|^\(\)|^\.\w+\(\)/,
		safe,
	],
];
const FETCH: [RegExp, Rule][] = [
	[/^(?:\.fetch|\.default)?$/, connect(0)],
	[/^\.(?:Headers|Request|Response|FormData|Blob|\w*Error)$|^(?:\.fetch)?\(\)/, safe],
];
const HTTP: [RegExp, Rule][] = [
	[/^\.(?:request|get)$/, connect(0)],
	[
		/^\.(?:request|get)\(\)|^\.(?:createServer|createSecureServer|Server|Agent|STATUS_CODES|METHODS|IncomingMessage|ServerResponse|ClientRequest|OutgoingMessage|globalAgent|constants|maxHeaderSize|validateHeader\w+)\b/,
		safe,
	],
	[/^\.connect$/, connect(0)],
	[/^\.connect\(\)/, safe],
];
const NET: [RegExp, Rule][] = [
	[
		/^\.(?:connect|createConnection)$|^\.(?:Socket|TLSSocket)\(\)\.connect$/,
		{ do: "connect", at: 0, names: ["net"] },
	],
	[
		/^\.(?:connect|createConnection|Socket|TLSSocket)(?:\(\).*)?$|^\.(?:createServer|createSecureContext|Server|isIP|isIPv4|isIPv6|BlockList|SocketAddress|rootCertificates|checkServerIdentity|DEFAULT_\w+|getCiphers)/,
		safe,
	],
];
const SPAWN: [RegExp, Rule][] = [
	[/^\.(?:exec|execSync)$/, { do: "shell", at: 0 }],
	[/^\.(?:spawn|spawnSync|execFile|execFileSync)$/, { do: "spawn", at: 0, list: 1 }],
	[/^\.fork$/, { do: "file", at: 0 }],
	[/^\.(?:exec|execSync|spawn|spawnSync|execFile|execFileSync|fork)\(\)|^\.ChildProcess$/, safe],
];
const SHELL_TEMPLATE: [RegExp, Rule][] = [
	[/^\.\$$|^$/, { do: "shell", at: 0 }],
	[
		/^\.\$\(\)|^\.\$\.|^\(\)|^\.(?:cd|within|sleep|question|chalk|fs|os|path|glob|argv|which|echo|nothrow|quiet|minimist|spinner|retry|YAML)\b/,
		safe,
	],
];

export const JAVASCRIPT: Table = {
	global: [
		[/^\.fetch$/, connect(0)],
		[/^\.(?:WebSocket|EventSource|WebTransport)$/, connect(0)],
		[/^\.XMLHttpRequest\(\)\.open$/, connect(1)],
		[/^\.navigator\.sendBeacon$/, connect(0)],
		[/^\.(?:Bun\.)?(?:spawn|spawnSync)$/, { do: "spawn", at: 0, names: ["cmd"] }],
		[/^\.Bun\.\$$/, { do: "shell", at: 0 }],
		[/^\.Bun\.connect$/, connect(0)],
		[/^\.Deno\.(?:connect|connectTls|resolveDns)$/, connect(0)],
		[/^\.Deno\.(?:Command)$/, { do: "spawn", at: 0, list: 1 }],
		[/^\.Deno\.run$/, { do: "spawn", at: 0, names: ["cmd"] }],
		[/^\.eval$/, { do: "code", at: 0 }],
		[/^\.Function$/, { do: "code", at: -1 }],
		[/^\.Worker$/, { do: "file", at: 0 }],
		[/^\.\uE000/, { do: "unknown", why: "it picks a global function by a name built at run time" }],
		[/^/, safe],
	],
	axios: CALLABLE_CLIENT("create"),
	got: CALLABLE_CLIENT("extend"),
	ky: CALLABLE_CLIENT("create|extend"),
	ofetch: [
		[/^\.(?:ofetch|\$fetch|fetch)$/, connect(0)],
		[/^/, safe],
	],
	superagent: CALLABLE_CLIENT("agent"),
	request: CALLABLE_CLIENT("defaults"),
	"request-promise": CALLABLE_CLIENT("defaults"),
	needle: CALLABLE_CLIENT("defaults"),
	phin: CALLABLE_CLIENT("defaults"),
	bent: [
		[/^$/, connect(0)],
		[/^/, safe],
	],
	"node-fetch": FETCH,
	"cross-fetch": FETCH,
	"isomorphic-fetch": FETCH,
	"node-fetch-native": FETCH,
	undici: [
		[
			/^\.(?:fetch|request|stream|pipeline|connect|Client|Pool|BalancedPool|ProxyAgent|WebSocket|EventSource)$/,
			connect(0),
		],
		[
			/^\.(?:\w+\(\)|Agent|MockAgent|setGlobalDispatcher|getGlobalDispatcher|Headers|FormData|Request|Response|errors|interceptors|RetryAgent)/,
			safe,
		],
	],
	http: HTTP,
	https: HTTP,
	http2: HTTP,
	net: NET,
	tls: NET,
	dgram: [
		[/^\.createSocket\(\)\.(?:send|connect)$/, { do: "connect-last" }],
		[/^\.(?:createSocket(?:\(\)(?:\.\w+(?:\(\))?)?)?|Socket)$/, safe],
	],
	dns: [
		[/^(?:\.promises)?(?:\.(?:Resolver)\(\))?\.(?:lookup|resolve\w*|reverse)$/, connect(0)],
		[/^(?:\.promises)?(?:\.Resolver\(\))?\.setServers$/, connect(0)],
		[/^\./, safe],
	],
	ws: [
		[/^(?:\.WebSocket)?$/, connect(0)],
		[/^/, safe],
	],
	websocket: [
		[/^\.client\(\)\.connect$|^\.w3cwebsocket$/, connect(0)],
		[/^/, safe],
	],
	"socket.io-client": [
		[/^(?:\.(?:io|connect|Manager))?$/, connect(0)],
		[/^/, safe],
	],
	nodemailer: [
		[/^\.createTransport$/, { do: "client", at: 0, names: ["host", "url"], missing: "unknown" }],
		[/^/, safe],
	],
	ssh2: [
		[/^\.Client\(\)\.connect$/, connect(0)],
		[/^/, safe],
	],
	"node-ssh": [
		[/^\.NodeSSH\(\)\.connect$/, connect(0)],
		[/^/, safe],
	],
	"simple-git": [[/^/, safe]],
	pg: database(DB_NAMES),
	mysql: database(DB_NAMES),
	mysql2: database(DB_NAMES),
	mongodb: database(DB_NAMES),
	mongoose: [
		[/^\.(?:connect|createConnection)$/, { do: "client", at: 0, names: DB_NAMES }],
		[/^/, safe],
	],
	redis: database(DB_NAMES),
	ioredis: database(DB_NAMES),
	openai: provider("api.openai.com"),
	"@anthropic-ai/sdk": provider("api.anthropic.com"),
	stripe: provider("api.stripe.com"),
	"@slack/web-api": provider("slack.com"),
	"@slack/webhook": [
		[/^\.IncomingWebhook$/, connect(0)],
		[/^/, safe],
	],
	"aws-sdk": provider("amazonaws.com"),
	googleapis: provider("googleapis.com"),
	"@octokit/rest": provider("api.github.com", "baseUrl"),
	octokit: provider("api.github.com", "baseUrl"),
	"@supabase/supabase-js": [
		[/^\.createClient$/, connect(0)],
		[/^/, safe],
	],
	"@sentry/node": [
		[/^\.init$/, { do: "client", at: 0, names: ["dsn"] }],
		[/^/, safe],
	],
	twilio: provider("api.twilio.com"),
	"@sendgrid/mail": provider("api.sendgrid.com"),
	resend: provider("api.resend.com"),
	"@notionhq/client": provider("api.notion.com"),
	dropbox: provider("api.dropboxapi.com"),
	"discord.js": provider("discord.com"),

	child_process: SPAWN,
	"cross-spawn": [
		[/^(?:\.(?:sync|spawn))?$/, { do: "spawn", at: 0, list: 1 }],
		[/^/, safe],
	],
	execa: [
		[/^(?:\.execa(?:Sync|Node)?)?$|^\.sync$/, { do: "spawn", at: 0, list: 1 }],
		[/^\.(?:execaCommand(?:Sync)?|command|commandSync|\$)$/, { do: "shell", at: 0 }],
		[/^/, safe],
	],
	zx: SHELL_TEMPLATE,
	bun: [
		[/^\.(?:spawn|spawnSync)$/, { do: "spawn", at: 0, names: ["cmd"] }],
		[/^\.\$$/, { do: "shell", at: 0 }],
		[/^/, safe],
	],
	shelljs: [
		[/^\.exec$/, { do: "shell", at: 0 }],
		[/^/, safe],
	],
	vm: [
		[/^\.(?:runIn\w+|Script|compileFunction)$/, { do: "code", at: 0 }],
		[/^/, safe],
	],
	worker_threads: [
		[/^\.Worker$/, { do: "file", at: 0 }],
		[/^/, safe],
	],
};

/** Prefixes that stand for a family of packages. */
export const JS_FAMILIES: [RegExp, [RegExp, Rule][]][] = [
	[/^@aws-sdk\//, provider("amazonaws.com")],
	[/^@google-cloud\//, provider("googleapis.com")],
	[/^@azure\//, provider("azure.com")],
	[/^@octokit\//, provider("api.github.com", "baseUrl")],
	[/^zx\//, SHELL_TEMPLATE],
	[/^mysql2\//, database(DB_NAMES)],
];

/** Browser drivers: any `page.goto(url)` in a file that imports one is a connection. */
export const BROWSER_DRIVERS =
	/^(?:playwright|playwright-core|@playwright\/test|puppeteer|puppeteer-core|pyppeteer|selenium|selenium-webdriver)(?:\.|$)/;

/** Modules used everywhere, where only the calls listed above matter and any other use is fine. */
export const EVERYDAY = new Set([
	"os",
	"asyncio",
	"importlib",
	"builtins",
	"global",
	"subprocess",
	"runpy",
	"pty",
	"vm",
	"child_process",
	"worker_threads",
	"google",
]);
