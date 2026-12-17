import { describe, expect, it } from "vitest";
import { buildCurlCommand } from "./CurlCommand.ts";
import { parseCurlCommand } from "./CurlImport.ts";

describe("parseCurlCommand", () => {
    it("parses a simple GET request", () => {
        const parsed = parseCurlCommand("curl https://example.com");

        expect(parsed.method).toBe("GET");
        expect(parsed.url).toBe("https://example.com");
        expect(parsed.headers).toEqual([]);
        expect(parsed.body).toBeUndefined();
    });

    it("parses POST with JSON body", () => {
        const parsed = parseCurlCommand(
            "curl -X POST https://api.example.com/items -H 'Content-Type: application/json' -d '{\"name\":\"bifrost\"}'"
        );

        expect(parsed.method).toBe("POST");
        expect(parsed.url).toBe("https://api.example.com/items");
        expect(parsed.headers).toEqual([
            { name: "Content-Type", value: "application/json", enabled: true },
        ]);
        expect(parsed.body).toEqual({
            type: "raw",
            content: "{\"name\":\"bifrost\"}",
        });
    });

    it("preserves repeated headers", () => {
        const parsed = parseCurlCommand(
            "curl https://example.com -H 'X-Test: one' -H 'X-Test: two'"
        );

        expect(parsed.headers).toEqual([
            { name: "X-Test", value: "one", enabled: true },
            { name: "X-Test", value: "two", enabled: true },
        ]);
    });

    it("handles multiline commands", () => {
        const parsed = parseCurlCommand(
            "curl https://example.com \\\n  -H 'Accept: application/json' \\\n  --data-raw 'a=1&b=2'"
        );

        expect(parsed.method).toBe("POST");
        expect(parsed.url).toBe("https://example.com");
        expect(parsed.headers).toEqual([
            { name: "Accept", value: "application/json", enabled: true },
        ]);
        expect(parsed.body).toEqual({
            type: "raw",
            content: "a=1&b=2",
        });
    });

    it("keeps quoted values and template variables", () => {
        const parsed = parseCurlCommand(
            "curl \"https://api.example.com/{{resource}}\" -H 'X-Env: {{env}}' --data-raw '{\"query\":\"{{query}}\"}'"
        );

        expect(parsed.url).toBe("https://api.example.com/{{resource}}");
        expect(parsed.headers).toEqual([
            { name: "X-Env", value: "{{env}}", enabled: true },
        ]);
        expect(parsed.body).toEqual({
            type: "raw",
            content: "{\"query\":\"{{query}}\"}",
        });
    });

    it("keeps query params from URL", () => {
        const parsed = parseCurlCommand("curl 'https://example.com/search?q=abc&x=1'");
        expect(parsed.url).toBe("https://example.com/search?q=abc&x=1");
    });

    it("uses implicit POST when data is present", () => {
        const parsed = parseCurlCommand("curl https://example.com -d 'a=1'");
        expect(parsed.method).toBe("POST");
        expect(parsed.body).toEqual({ type: "raw", content: "a=1" });
    });

    it("uses implicit POST when multipart form fields are present", () => {
        const parsed = parseCurlCommand("curl https://example.com/upload -F 'name=value'");
        expect(parsed.method).toBe("POST");
        expect(parsed.body).toEqual({
            type: "multipart",
            fields: [{ kind: "text", name: "name", value: "value" }],
        });
    });

    it("parses multipart text and file form fields", () => {
        const parsed = parseCurlCommand(
            "curl -X POST https://example.com/upload -F 'description=test' -F 'file=@/tmp/file.png'"
        );

        expect(parsed.method).toBe("POST");
        expect(parsed.body).toEqual({
            type: "multipart",
            fields: [
                { kind: "text", name: "description", value: "test" },
                { kind: "file", name: "file", file_path: "/tmp/file.png" },
            ],
        });
    });

    it("supports explicit methods", () => {
        const withHead = parseCurlCommand("curl -I https://example.com");
        const withPut = parseCurlCommand("curl --request PUT https://example.com/resource");

        expect(withHead.method).toBe("HEAD");
        expect(withPut.method).toBe("PUT");
    });

    it("rejects invalid input", () => {
        expect(() => parseCurlCommand("")).toThrow();
        expect(() => parseCurlCommand("curl")).toThrow();
        expect(() => parseCurlCommand("curl 'https://example.com")).toThrow();
    });

    it("roundtrips with Copy as cURL export", () => {
        const curl = buildCurlCommand({
            method: "post",
            url: "https://api.example.com/items",
            headers: [
                { key: "Content-Type", value: "application/json" },
                { key: "X-Trace", value: "{{traceId}}" },
            ],
            body: {
                type: "raw",
                text: "{\"name\":\"bifrost\"}",
                content_type: "application/json",
            },
        });

        const parsed = parseCurlCommand(curl);

        expect(parsed.method).toBe("POST");
        expect(parsed.url).toBe("https://api.example.com/items");
        expect(parsed.headers).toEqual([
            { name: "Content-Type", value: "application/json", enabled: true },
            { name: "X-Trace", value: "{{traceId}}", enabled: true },
        ]);
        expect(parsed.body).toEqual({
            type: "raw",
            content: "{\"name\":\"bifrost\"}",
        });
    });

    it("builds multipart cURL with text and file fields", () => {
        const curl = buildCurlCommand({
            method: "post",
            url: "https://api.example.com/upload",
            headers: [{ key: "Content-Type", value: "multipart/form-data" }],
            body: {
                type: "multipart",
                fields: [
                    { kind: "text", name: "description", value: "test" },
                    { kind: "file", name: "file", file_path: "/tmp/image.png" },
                ],
            },
        });

        expect(curl).toContain("-F 'description=test'");
        expect(curl).toContain("-F 'file=@/tmp/image.png'");
        expect(curl).not.toContain("Content-Type: multipart/form-data");
    });

    it("escapes multipart cURL values safely", () => {
        const curl = buildCurlCommand({
            method: "post",
            url: "https://api.example.com/upload",
            body: {
                type: "multipart",
                fields: [
                    { kind: "text", name: "note", value: "a'b" },
                    { kind: "file", name: "file", file_path: "/tmp/it's.png" },
                ],
            },
        });

        expect(curl).toContain(`-F 'note=a'"'"'b'`);
        expect(curl).toContain(`-F 'file=@/tmp/it'"'"'s.png'`);
    });
});


it("round trips query templates and encoded literals through cURL", () => {
    const url = "https://example.com?q={{name}}&tag=one&tag=two&literal=a%26b";
    const command = buildCurlCommand({ method: "POST", url, query: [
        { key: "q", value: "{{name}}" }, { key: "tag", value: "one" },
        { key: "tag", value: "two" }, { key: "literal", value: "a&b" },
    ] });
    expect(parseCurlCommand(command).url).toBe(url);
});

describe("cURL option and encoding semantics", () => {
    const url = "https://example.com/p?key=%2F&empty=#fragment";
    it("imports permissions with line continuations and a shell variable", () => {
        const parsed = parseCurlCommand(`curl -iG 'https://api.example.com/permissions' \\
          -H "X-AccessToken: $ACCESS_TOKEN" \\
          --data-urlencode 'activities=resource:create,resource:view' \\
          --data-urlencode 'types=ORG' \\
          --data-urlencode 'relationships=TYPE_A,TYPE_B'`);
        expect(parsed.method).toBe("GET");
        expect(parsed.body).toBeUndefined();
        expect(parsed.warnings).toEqual([]);
        expect(parsed.headers[0].value).toBe("{{ACCESS_TOKEN}}");
        expect(parsed.url).toBe("https://api.example.com/permissions?activities=resource%3Acreate%2Cresource%3Aview&types=ORG&relationships=TYPE_A%2CTYPE_B");
    });

    it.each(["-kGL", "-k -G -L", "--insecure --get --location"])("handles %s", flags => {
        const parsed = parseCurlCommand(`curl --data-urlencode 'key=é +&=%2F' '${url}' ${flags} -dkey= --data-urlencode=key=a=b`);
        expect(parsed.url).toBe("https://example.com/p?key=%2F&empty=&key=%C3%A9+%2B%26%3D%252F&key=&key=a%3Db#fragment");
        expect(parsed.warnings.join(" ")).toMatch(/insecure.*location/);
        expect(parsed.body).toBeUndefined();
    });

    it.each(["-iGXPUT -dx=1", "-X PUT -dx=1 --get", "--request=PUT -IG -d x=1"])("honors explicit methods %s", flags => {
        expect(parseCurlCommand(`curl ${flags} https://example.com`)).toMatchObject({ method: "PUT", url: "https://example.com?x=1" });
    });

    it("distinguishes HEAD, literal dollars, empty arguments and attached values", () => {
        const parsed = parseCurlCommand(`curl -iIH'X: $L' -H "Y: \\$L" https://example.com`);
        expect(parsed.method).toBe("HEAD");
        expect(parsed.headers.map(h => h.value)).toEqual(["$L", "$L"]);
        expect(parseCurlCommand("curl -i https://example.com -d ''").body).toEqual({ type: "raw", content: "" });
        expect(parseCurlCommand("curl -XGET https://example.com --data-urlencode '=a b' -dx").body)
            .toEqual({ type: "raw", content: "a+b&x" });
        expect(() => parseCurlCommand("curl https://example.com -iGH")).toThrow(/header/);
        expect(parseCurlCommand("curl -xproxy https://example.com --data-urlencode a@file").warnings).toHaveLength(2);
    });

    it("round trips resolved auth, repeated form values, and empty headers", () => {
        const command = buildCurlCommand({
            url, method: "patch", auth: { type: "api_key", in: "query", key: "key", value: "{{secret}}" },
            headers: [{ key: "Empty", value: "" }, { key: "Off", value: "x", enabled: false }],
            body: { type: "form", fields: [{ key: "a b", value: "{{secret}}" }, { key: "a b", value: "" }] },
        }, new Map([["secret", "a&=é"]]));
        const parsed = parseCurlCommand(command);
        expect(new URL(parsed.url).searchParams.getAll("key")).toEqual(["/", "a&=é"]);
        expect(parsed.headers.map(h => h.name)).toEqual(["Empty", "Content-Type"]);
        expect(parsed.body).toEqual({ type: "raw", content: "a+b=a%26%3D%C3%A9&a+b=" });
    });

    it("preserves literal multipart text and Basic auth", () => {
        const fields = [{ kind: "text" as const, name: "name", value: "@file;type=text/plain" }];
        const parsed = parseCurlCommand(buildCurlCommand({
            method: "post", url, body: { type: "multipart", fields },
            auth: { type: "basic", username: "user", password: "p:a" },
        }));
        expect(parsed.url).toBe(url);
        expect(parsed.body).toEqual({ type: "multipart", fields });
        expect(parsed.headers[0].value).toBe("Basic " + btoa("user:p:a"));
    });
});

it("round trips file metadata and reports options with unknown arity", () => {
    const fields = [{ kind: "file" as const, name: "blob", file_path: "/tmp/image", file_name: "a.png", mime_type: "image/png" }];
    const command = buildCurlCommand({ method: "PUT", url: "https://example.com", body: { type: "multipart", fields } });
    expect(parseCurlCommand(command).body).toEqual({ type: "multipart", fields });
    expect(() => parseCurlCommand("curl --unknown value https://example.com")).toThrow(/unknown/);
});

it("resolves query and header variables before quoting and fails on missing values", () => {
    const request = {
        method: "GET", url: "{{base}}/path?q={{value}}&q=",
        auth: { type: "api_key" as const, in: "header" as const, key: "X-Key", value: "{{value}}" },
    };
    expect(() => buildCurlCommand(request, new Map())).toThrow(/Unresolved cURL variable/);
    const parsed = parseCurlCommand(buildCurlCommand(request, new Map([["base", "https://example.com"], ["value", "a&b's"]])));
    expect(parsed.url).toBe("https://example.com/path?q=a%26b%27s&q=");
    expect(parsed.headers[0].value).toBe("a&b's");
});
