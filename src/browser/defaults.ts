/**
 * Default browser-tool patterns and search engines.
 *
 * pi has no built-in browser: browser actions arrive as tools an extension or MCP adapter registers.
 * They are recognized by tool name, matched case-insensitively against `*` glob patterns. Defaults
 * cover the Playwright MCP server (`browser_navigate`, `browser_type`, …, with any prefix an adapter
 * adds) and Chrome-extension style tools (`…chrome…__navigate`, `form_input`, `computer`, …).
 * Each list can be replaced in `pi-guru.json` under `browser`.
 */

/** Tools that load a URL. Free, except the exceptions in `browser.ts`. */
export const DEFAULT_NAVIGATE_TOOLS: readonly string[] = [
	"*browser_navigate",
	"*browser_navigate_back",
	"*browser_navigate_forward",
	"*browser_reload",
	"*chrome*navigate",
	"*chrome*tabs_create*",
];

/** Tools that write to a page (type, fill, upload, clicks, scripts). So is any `browser_…` tool on no list. */
export const DEFAULT_WRITE_TOOLS: readonly string[] = [
	"*browser_type",
	"*browser_fill_form",
	"*browser_file_upload",
	"*browser_select_option",
	"*browser_press_key",
	"*browser_click",
	"*browser_drag",
	"*browser_evaluate",
	"*browser_run_code",
	"*browser_run_code_unsafe",
	"*browser_handle_dialog",
	"*browser_drop",
	"*browser_press_sequentially",
	"*browser_keydown",
	"*browser_keyup",
	"*browser_check",
	"*browser_uncheck",
	"*browser_mouse_click_xy",
	"*browser_mouse_down",
	"*browser_mouse_up",
	"*browser_mouse_drag_xy",
	"*browser_webmcp_call",
	"*browser_route",
	"*browser_set_storage_state",
	"*chrome*form_input",
	"*chrome*file_upload",
	"*chrome*upload_image",
	"*chrome*computer",
	"*chrome*javascript_tool",
	"*chrome*browser_batch",
];

/** Tools that only read the page or manage the browser. Free, unless the call names a file. */
export const DEFAULT_READ_TOOLS: readonly string[] = [
	"*browser_snapshot",
	"*browser_take_screenshot",
	"*browser_console_messages",
	"*browser_network_requests",
	"*browser_wait_for",
	"*browser_hover",
	"*browser_close",
	"*browser_resize",
	"*browser_tabs",
	"*browser_install",
	"*browser_find",
	"*browser_network_request",
	"*browser_network_clear",
	"*browser_console_clear",
	"*browser_emulate_media",
	"*browser_generate_locator",
	"*browser_get_config",
	"*browser_route_list",
	"*browser_highlight",
	"*browser_hide_highlight",
	"*browser_annotate",
	"*browser_mouse_move_xy",
	"*browser_mouse_wheel",
	"*browser_start_recording",
	"*browser_stop_recording",
	"*browser_start_tracing",
	"*browser_stop_tracing",
	"*browser_start_video",
	"*browser_stop_video",
	"*browser_video_*",
	"*browser_verify_*",
	"*browser_webmcp_list",
	"*browser_pdf_save",
	"*chrome*read_page",
	"*chrome*get_page_text",
	"*chrome*find",
	"*chrome*tabs_context*",
	"*chrome*tabs_close*",
	"*chrome*read_console_messages",
	"*chrome*read_network_requests",
	"*chrome*resize_window",
	"*chrome*gif_creator",
];

/** Search engines trusted for browser navigation and typing (not for Bash egress). Exact hosts. */
export const DEFAULT_SEARCH_ENGINES: readonly string[] = [
	"google.com",
	"www.google.com",
	"bing.com",
	"www.bing.com",
	"duckduckgo.com",
	"html.duckduckgo.com",
	"lite.duckduckgo.com",
	"search.brave.com",
	"startpage.com",
	"www.startpage.com",
	"www.ecosia.org",
	"search.yahoo.com",
	"kagi.com",
	"www.qwant.com",
];
