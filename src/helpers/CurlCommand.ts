import type { RequestAuth, GeneratedHeaderControl } from "../types.ts";
import { parseQueryString, splitUrlQuery, synchronizeEditableUrl } from "./queryParams.ts";

type CurlKeyValue = {
    key: string;
    value: string;
    enabled?: boolean;
};

type CurlMultipartField =
    | {
          kind: "text";
          name: string;
          value: string;
          enabled?: boolean;
      }
    | {
          kind: "file";
          name: string;
          file_path: string;
          file_name?: string;
          mime_type?: string;
          enabled?: boolean;
      };

type CurlBodyLike =
    | { type: "none" }
    | { type: "raw"; content_type?: string; text: string }
    | { type: "json"; value: unknown; text?: string }
    | { type: "form"; fields: CurlKeyValue[] }
    | { type: "multipart"; fields: CurlMultipartField[] };

export type RequestLike = {
    method: string;
    url: string;
    headers?: CurlKeyValue[];
    query?: CurlKeyValue[];
    body?: CurlBodyLike;
    auth?: RequestAuth;
    generated_headers?: GeneratedHeaderControl[];
};

type BodyBuildResult = {
    hasExplicitBody: boolean;
    data: string | null;
    formDataEntries: { option: string; value: string }[];
    implicitContentType: string | null;
    isMultipart: boolean;
};

function unsupportedBodyType(body: { type: string }): never {
    throw new Error(`Unsupported body type for cURL export: ${body.type}`);
}

function isEnabled(entry: { enabled?: boolean }): boolean {
    return entry.enabled !== false;
}

function shellSingleQuote(value: string): string {
    return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

function stripJsonComments(input: string): string {
    let out = "";
    let inString = false;
    let escaped = false;
    let inLineComment = false;
    let inBlockComment = false;

    for (let i = 0; i < input.length; i += 1) {
        const ch = input[i];
        const next = input[i + 1] ?? "";

        if (inLineComment) {
            if (ch === "\n") {
                inLineComment = false;
                out += ch;
            }
            continue;
        }

        if (inBlockComment) {
            if (ch === "*" && next === "/") {
                inBlockComment = false;
                i += 1;
                continue;
            }
            if (ch === "\n") {
                out += ch;
            }
            continue;
        }

        if (inString) {
            out += ch;
            if (escaped) {
                escaped = false;
                continue;
            }
            if (ch === "\\") {
                escaped = true;
                continue;
            }
            if (ch === "\"") {
                inString = false;
            }
            continue;
        }

        if (ch === "\"") {
            inString = true;
            out += ch;
            continue;
        }

        if (ch === "/" && next === "/") {
            inLineComment = true;
            i += 1;
            continue;
        }

        if (ch === "/" && next === "*") {
            inBlockComment = true;
            i += 1;
            continue;
        }

        out += ch;
    }

    return out;
}

function buildBody(body: CurlBodyLike | undefined, resolve: (text: string) => string): BodyBuildResult {
    if (!body || body.type === "none") {
        return {
            hasExplicitBody: false,
            data: null,
            formDataEntries: [],
            implicitContentType: null,
            isMultipart: false,
        };
    }

    if (body.type === "raw") {
        const contentType =
            typeof body.content_type === "string" && body.content_type.trim().length > 0
                ? body.content_type.trim()
                : null;
        return {
            hasExplicitBody: true,
            data: resolve(body.text),
            formDataEntries: [],
            implicitContentType: contentType && resolve(contentType),
            isMultipart: false,
        };
    }

    if (body.type === "json") {
        if (typeof body.text === "string" && body.text.trim().length > 0) {
            return {
                hasExplicitBody: true,
                data: stripJsonComments(resolve(body.text)),
                formDataEntries: [],
                implicitContentType: "application/json",
                isMultipart: false,
            };
        }

        try {
            const serialized = JSON.stringify(body.value);
            return {
                hasExplicitBody: true,
                data: resolve(serialized ?? "null"),
                formDataEntries: [],
                implicitContentType: "application/json",
                isMultipart: false,
            };
        } catch (error) {
            throw new Error(
                `Failed to serialize JSON body: ${error instanceof Error ? error.message : String(error)}`
            );
        }
    }

    if (body.type === "form") {
        const activeFields = body.fields.filter((entry) => {
            if (!isEnabled(entry)) return false;
            return entry.key.trim().length > 0;
        });
        return {
            hasExplicitBody: true,
            data: new URLSearchParams(activeFields.map(entry => [resolve(entry.key), resolve(entry.value)])).toString(),
            formDataEntries: [],
            implicitContentType: "application/x-www-form-urlencoded",
            isMultipart: false,
        };
    }

    if (body.type === "multipart") {
        const activeFields = body.fields.filter((field) => {
            if (!isEnabled(field)) return false;
            return field.name.trim().length > 0;
        });
        const formDataEntries = activeFields.map(field => {
            const name = resolve(field.name);
            if (name.includes("=")) throw new Error("Cannot export multipart names containing '='.");
            if (field.kind === "text") {
                const value = resolve(field.value);
                const literal = /^[@<"]|;|^\s|\s$/.test(value);
                return { option: literal ? "--form-string" : "-F", value: `${name}=${value}` };
            }
            const path = resolve(field.file_path);
            if (!path || path === "-" || /[,;"]|^\s|\s$/.test(path))
                throw new Error("Unsupported multipart file path for cURL.");
            const filename = resolve(field.file_name ?? "").trim();
            const mime = resolve(field.mime_type ?? "").trim();
            if (/[,;"\r\n]/.test(filename + mime)) throw new Error("Unsupported multipart metadata for cURL.");
            const suffix = (filename ? ";filename=" + filename : "") + (mime ? ";type=" + mime : "");
            return { option: "-F", value: `${name}=@${path}${suffix}` };
        });
        return {
            hasExplicitBody: true,
            data: null,
            formDataEntries,
            implicitContentType: null,
            isMultipart: true,
        };
    }

    return unsupportedBodyType(body);
}

export function buildCurlCommand(request: RequestLike, variables?: ReadonlyMap<string, string>): string {
    function resolve(text: string): string {
        if (!variables) return text;
        return text.replace(/{{([^{}]+)}}/g, (_, name: string) => {
            const value = variables?.get(name.trim());
            if (value === undefined) throw new Error(`Unresolved cURL variable: ${name}`);
            return value;
        });
    }

    const method = request.method.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_-]*$/.test(method)) throw new Error("Invalid HTTP method.");
    const url = request.url.trim();
    if (!url) throw new Error("Request URL is empty.");
    const { beforeQuery, query, hash } = splitUrlQuery(url);
    const rows = request.query?.length ? request.query : parseQueryString(query);
    const params = rows.filter(isEnabled).map(row => ({ key: resolve(row.key), value: resolve(row.value) }));
    const headers = (request.headers ?? []).filter(isEnabled).map(row => ({
        key: resolve(row.key).trim(), value: resolve(row.value),
    })).filter(row => row.key);
    const auth = request.auth;
    if (auth?.type === "bearer" || auth?.type === "api_key") {
        const key = auth.type === "bearer" ? "Authorization" : resolve(auth.key).trim();
        const value = auth.type === "bearer" ? "Bearer " + resolve(auth.token) : resolve(auth.value);
        if (key && auth.type === "api_key" && auth.in === "query") params.push({ key, value });
        else if (key) {
            const existing = headers.find(row => row.key.toLowerCase() === key.toLowerCase());
            if (existing) existing.value = value;
            else headers.push({ key, value });
        }
    }

    const base = resolve(beforeQuery) + (query ? "?" + query : "") + resolve(hash);
    const fullUrl = !query && !params.length ? base : synchronizeEditableUrl(base, params);
    const body = buildBody(request.body, resolve);
    const parts = [`curl -g ${method === "HEAD" && !body.hasExplicitBody ? "-I" : "-X " + method} --url ${shellSingleQuote(fullUrl)}`];
    if (auth?.type === "basic") {
        parts.push("-u " + shellSingleQuote(resolve(auth.username) + ":" + resolve(auth.password)));
    }

    for (const { key, value } of headers) {
        if (body.isMultipart && /^(content-type|content-length)$/i.test(key)) continue;
        if (/^@|[:\r\n]/.test(key) || /[\r\n]/.test(value)) throw new Error("Invalid HTTP header.");
        parts.push("-H " + shellSingleQuote(value ? key + ": " + value : key + ";"));
    }
    if (body.isMultipart) {
        for (const entry of body.formDataEntries) {
            parts.push(entry.option + " " + shellSingleQuote(entry.value));
        }
    } else if (body.data !== null) {
        if (!headers.some(entry => entry.key.toLowerCase() === "content-type")) {
            const disabled = request.generated_headers?.some(h => h.key === "content-type" && !h.enabled);
            const type = disabled && request.body?.type !== "form" ? null : body.implicitContentType;
            if (type && /[\r\n]/.test(type)) throw new Error("Invalid Content-Type.");
            parts.push("-H " + shellSingleQuote(type ? "Content-Type: " + type : "Content-Type:"));
        }
        parts.push("--data-raw " + shellSingleQuote(body.data));
    }
    if (parts.some(part => part.includes("\0"))) throw new Error("Shell arguments cannot contain NUL.");
    return parts.join(" \\\n  ");
}
