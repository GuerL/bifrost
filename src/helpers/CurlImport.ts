type ParsedField =
    | { kind: "text"; name: string; value: string }
    | { kind: "file"; name: string; file_path: string; file_name?: string; mime_type?: string };

export type ParsedCurlRequest = {
    name: string;
    method: string;
    url: string;
    headers: { name: string; value: string; enabled: boolean }[];
    body?:
        | {
              type: "raw";
              content: string;
          }
        | {
              type: "multipart";
              fields: ParsedField[];
          };
    suppressContentType?: boolean;
    warnings: string[];
};

type TokenizeMode = "unquoted" | "single" | "double";

const aliases: Record<string, string> = {
    i: "include", G: "get", I: "head", k: "insecure", L: "location",
    s: "silent", S: "show-error", v: "verbose", g: "globoff",
    X: "request", H: "header", d: "data", F: "form", u: "user",
    o: "output", b: "cookie", x: "proxy", A: "user-agent", e: "referer",
    m: "max-time", E: "cert", T: "upload-file", K: "config",
};
const takesValue = new Set([
    "url", "request", "header", "data", "data-raw", "data-binary", "data-ascii",
    "data-urlencode", "form", "form-string", "user", "output", "cookie", "proxy",
    "cert", "key", "cacert", "resolve", "connect-timeout", "max-time", "user-agent",
    "referer", "upload-file", "config", "json", "url-query", "oauth2-bearer",
]);
const presentation = new Set(["include", "show-headers", "silent", "show-error", "verbose", "globoff", "output"]);

function tokenizeShellLike(input: string): string[] {
    const tokens: string[] = [];
    let current = "";
    let started = false;
    let mode: TokenizeMode = "unquoted";
    let cursor = 0;

    while (cursor < input.length) {
        const ch = input[cursor];
        const next = input[cursor + 1] ?? "";
        const nextNext = input[cursor + 2] ?? "";

        if (ch === "$" && mode !== "single") {
            const variable = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(input.slice(cursor));
            if (variable) {
                current += `{{${variable[1] ?? variable[2]}}}`;
                cursor += variable[0].length;
                continue;
            }
        }

        if (mode === "unquoted") {
            if (/\s/.test(ch)) {
                if (started || current) tokens.push(current);
                started = false;
                current = "";
                cursor += 1;
                continue;
            }

            if (ch === "'") {
                started = true;
                mode = "single";
                cursor += 1;
                continue;
            }

            if (ch === "\"") {
                started = true;
                mode = "double";
                cursor += 1;
                continue;
            }

            if (ch === "\\") {
                if (next === "\n") {
                    cursor += 2;
                    continue;
                }
                if (next === "\r" && nextNext === "\n") {
                    cursor += 3;
                    continue;
                }
                if (!next) {
                    throw new Error("Invalid cURL command: trailing escape character.");
                }
                current += next;
                cursor += 2;
                continue;
            }

            current += ch;
            cursor += 1;
            continue;
        }

        if (mode === "single") {
            if (ch === "'") {
                mode = "unquoted";
                cursor += 1;
                continue;
            }

            current += ch;
            cursor += 1;
            continue;
        }

        if (ch === "\"") {
            mode = "unquoted";
            cursor += 1;
            continue;
        }

        if (ch === "\\") {
            if (next === "\n") {
                cursor += 2;
                continue;
            }
            if (next === "\r" && nextNext === "\n") {
                cursor += 3;
                continue;
            }
            if (!next) {
                throw new Error("Invalid cURL command: trailing escape character.");
            }
            if (next === "\"" || next === "\\" || next === "$" || next === "`") {
                current += next;
                cursor += 2;
                continue;
            }
        }

        current += ch;
        cursor += 1;
    }

    if (mode !== "unquoted") {
        throw new Error("Invalid cURL command: unterminated quote.");
    }

    if (started || current) tokens.push(current);
    return tokens;
}

function pushWarning(warnings: string[], warning: string) {
    if (!warnings.includes(warning)) {
        warnings.push(warning);
    }
}

function parseHeaderValue(input: string): { name: string; value: string } {
    const separatorIndex = input.indexOf(":");
    if (separatorIndex === -1) {
        return {
            name: input.trim(),
            value: "",
        };
    }

    return {
        name: input.slice(0, separatorIndex).trim(),
        value: input.slice(separatorIndex + 1).trim(),
    };
}

function encodeBase64(value: string): string {
    const bytes = new TextEncoder().encode(value);
    if (bytes.length === 0) return "";

    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let output = "";
    let index = 0;

    while (index < bytes.length) {
        const byte1 = bytes[index];
        const byte2 = index + 1 < bytes.length ? bytes[index + 1] : 0;
        const byte3 = index + 2 < bytes.length ? bytes[index + 2] : 0;

        const triplet = (byte1 << 16) | (byte2 << 8) | byte3;
        output += alphabet[(triplet >> 18) & 0x3f];
        output += alphabet[(triplet >> 12) & 0x3f];
        output += index + 1 < bytes.length ? alphabet[(triplet >> 6) & 0x3f] : "=";
        output += index + 2 < bytes.length ? alphabet[triplet & 0x3f] : "=";
        index += 3;
    }

    return output;
}

// curl expects an already escaped name and a literal value, even for "%xx".
function encodeData(value: string): string {
    const equal = value.indexOf("=");
    const prefix = equal > 0 ? value.slice(0, equal + 1) : "";
    return prefix + value.slice(equal + 1).split(/({{[^{}]+}})/).map((part, index) =>
        index % 2 ? part : encodeURIComponent(part)
            .replace(/[!'()*]/g, ch => "%" + ch.charCodeAt(0).toString(16).toUpperCase())
            .replace(/%20/g, "+")
    ).join("");
}

function deriveRequestName(url: string): string {
    const trimmed = url.trim();
    if (!trimmed) return "Imported cURL request";

    try {
        const parsed = new URL(trimmed);
        const segments = parsed.pathname.split("/").filter((entry) => entry.length > 0);
        if (segments.length > 0) {
            return decodeURIComponent(segments[segments.length - 1]);
        }
        return parsed.hostname || "Imported cURL request";
    } catch {
        const withoutQuery = trimmed.split("?")[0].split("#")[0].replace(/\/+$/, "");
        if (withoutQuery.length === 0) {
            return "Imported cURL request";
        }
        const segments = withoutQuery.split("/").filter((entry) => entry.length > 0);
        return segments[segments.length - 1] ?? "Imported cURL request";
    }
}

function parseFormField(value: string, literal: boolean): ParsedField | null {
    const separatorIndex = value.indexOf("=");
    if (separatorIndex <= 0) {
        return null;
    }

    const name = value.slice(0, separatorIndex).trim();
    if (!name) return null;

    const fieldValue = value.slice(separatorIndex + 1);
    if (!literal && fieldValue.startsWith("@")) {
        const [path, ...attributes] = fieldValue.slice(1).split(";");
        if (!path.trim() || /[,"]/.test(path) || path === "-") return null;
        const field: ParsedField = { kind: "file", name, file_path: path.trim() };
        for (const attribute of attributes) {
            if (attribute.startsWith("filename=")) field.file_name = attribute.slice(9);
            else if (attribute.startsWith("type=")) field.mime_type = attribute.slice(5);
            else return null;
        }
        return field;
    }

    return {
        kind: "text",
        name,
        value: fieldValue,
    };
}

export function parseCurlCommand(input: string): ParsedCurlRequest {
    const trimmedInput = input.trim();
    if (!trimmedInput) {
        throw new Error("cURL input is empty.");
    }

    const tokens = tokenizeShellLike(trimmedInput);
    if (tokens.length === 0) {
        throw new Error("cURL input is empty.");
    }

    let index = tokens[0].toLowerCase() === "curl" ? 1 : 0;
    if (index >= tokens.length) {
        throw new Error("Invalid cURL command: URL is missing.");
    }

    const state = {
        url: "", method: "", getMode: false, head: false,
        headers: [] as ParsedCurlRequest["headers"],
        dataSegments: [] as string[],
        formFields: [] as ParsedField[],
        warnings: [] as string[],
    };
    const warn = (message: string) => pushWarning(state.warnings, message);
    let suppressContentType = false;
    let credentials: string | undefined;
    let options = true;

    function apply(name: string, attached?: string) {
        const value = attached ?? (takesValue.has(name) ? tokens[index++] : "");
        if (value === undefined) throw new Error(`Missing value for --${name}.`);
        if (attached !== undefined && !takesValue.has(name)) throw new Error(`Unexpected value for --${name}.`);
        if (presentation.has(name)) return;
        switch (name) {
            case "url":
                if (state.url) warn("Multiple URLs detected. Using the first URL.");
                else state.url = value;
                break;
            case "request":
                if (!value.trim()) throw new Error("Empty request method.");
                state.method = value.trim().toUpperCase();
                break;
            case "head": state.head = true; break;
            case "get": state.getMode = true; break;
            case "user": credentials = value; break;
            case "header": {
                if (!value.includes(":") && !value.endsWith(";")) {
                    warn("Unsupported header syntax or header file.");
                    break;
                }
                const header = parseHeaderValue(value.replace(/^([^:]+);$/, "$1:"));
                if (!header.value && value.includes(":")) {
                    if (header.name.toLowerCase() === "content-type") suppressContentType = true;
                    else warn(`Cannot reproduce suppression of header ${header.name}.`);
                    break;
                }
                state.headers.push({ ...header, enabled: true });
                break;
            }
            case "form":
            case "form-string": {
                const field = parseFormField(value, name === "form-string");
                if (!field) warn("Ignored invalid or unsupported multipart field.");
                else {
                    if (name === "form" && field.kind === "text" && (/^[<"]/.test(field.value) || value.includes(";")))
                        warn("Complex multipart file or metadata syntax may not import faithfully.");
                    state.formFields.push(field);
                }
                break;
            }
            case "data":
            case "data-ascii":
            case "data-binary":
            case "data-raw":
            case "data-urlencode": {
                const encoded = name === "data-urlencode";
                const file = encoded ? !value.includes("=") && value.includes("@") : value.startsWith("@");
                if (file && name !== "data-raw") warn("File-based payloads are not supported and were ignored.");
                else state.dataSegments.push(encoded ? encodeData(value) : value);
                break;
            }
            default:
                // Unknown arity makes it unsafe to treat the next token as a URL.
                if (!takesValue.has(name) && !["insecure", "location", "compressed", "http1.1", "http2"].includes(name)) {
                    throw new Error(`Unsupported cURL option: --${name}.`);
                }
                warn(`Ignored unsupported option: --${name}.`);
        }
    }

    while (index < tokens.length) {
        const token = tokens[index++];
        if (!options || !token.startsWith("-") || token === "-") apply("url", token);
        else if (token === "--") options = false;
        else if (token.startsWith("--")) {
            const equal = token.indexOf("=");
            if (equal < 0) apply(token.slice(2));
            else apply(token.slice(2, equal), token.slice(equal + 1));
        } else {
            for (let offset = 1; offset < token.length; offset++) {
                const name = aliases[token[offset]];
                if (!name) throw new Error(`Unsupported cURL option: -${token[offset]}`);
                if (takesValue.has(name)) {
                    apply(name, token.slice(offset + 1) || undefined);
                    break;
                }
                apply(name);
            }
        }
    }

    if (credentials !== undefined && !state.headers.some(h => h.name.toLowerCase() === "authorization")) {
        if (!credentials.includes(":") || credentials.includes("{{")) warn("Interactive or templated Basic credentials require manual configuration.");
        else state.headers.push({ name: "Authorization", value: "Basic " + encodeBase64(credentials), enabled: true });
    }
    let url = state.url.trim();
    if (!url) throw new Error("Invalid cURL command: URL is missing.");
    let body: ParsedCurlRequest["body"];
    if (state.head && !state.getMode && state.dataSegments.length) {
        throw new Error("Cannot combine --head with data without --get.");
    }

    if (state.getMode) {
        const query = state.dataSegments.join("&");
        if (query) {
            const fragment = url.indexOf("#");
            const base = fragment < 0 ? url : url.slice(0, fragment);
            const separator = !base.includes("?") ? "?" : /[?&]$/.test(base) ? "" : "&";
            url = base + separator + query + url.slice(base.length);
        }
        if (state.formFields.length > 0) {
            pushWarning(state.warnings, "Ignored multipart form fields because --get mode was enabled.");
        }
    } else if (state.formFields.length > 0) {
        if (state.dataSegments.length > 0) {
            pushWarning(
                state.warnings,
                "Both --data and --form options were found. Imported as multipart; --data was ignored."
            );
        }
        body = {
            type: "multipart",
            fields: state.formFields,
        };
    } else if (state.dataSegments.length > 0) {
        body = {
            type: "raw",
            content: state.dataSegments.join("&"),
        };
    }

    const method = state.method || (state.head ? "HEAD" : body ? "POST" : "GET");

    return {
        name: deriveRequestName(url),
        method,
        url,
        headers: state.headers,
        body,
        suppressContentType,
        warnings: state.warnings,
    };
}
