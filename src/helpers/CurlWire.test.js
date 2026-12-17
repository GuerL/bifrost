import { execFile, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { buildCurlCommand } from "./CurlCommand.ts";
import { parseCurlCommand } from "./CurlImport.ts";

const available = process.platform !== "win32" && spawnSync("curl", ["--version"]).status === 0;
it.skipIf(!available)("matches curl GET encoding and executes exported requests in sh", async () => {
    const received = [];
    const server = createServer(async (req, res) => {
        let body = "";
        req.setEncoding("utf8");
        for await (const chunk of req) body += chunk;
        received.push({ url: req.url, method: req.method, headers: req.headers, body });
        res.end();
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    try {
        const url = `http://127.0.0.1:${server.address().port}/p?q=%2F&empty=`;
        const run = command => promisify(execFile)("sh", ["-c", command.replace(/^curl /, "curl -q --noproxy '*' ")], { timeout: 3000 });
        const original = `curl -iG '${url}' --data-urlencode 'q=é ,:=+%2F' --data-urlencode 'q='`;
        await run(original);
        const parsed = parseCurlCommand(original);
        await run(buildCurlCommand(parsed));
        const params = req => [...new URL(req.url, url).searchParams];
        expect(params(received[1])).toEqual(params(received[0]));
        expect(received[1]).toMatchObject({ method: "GET", body: "" });

        const token = "it's $HOME";
        const text = JSON.stringify({ value: "é ' $(echo test) \\" });
        const command = buildCurlCommand({
            method: "patch", url, auth: { type: "bearer", token: "{{token}}" },
            body: { type: "json", value: {}, text },
        }, new Map([["token", token]]));
        await run(command);
        expect(received[2]).toMatchObject({
            method: "PATCH", body: text, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        });
        expect(parseCurlCommand(command).body.content).toBe(text);
    } finally {
        server.close();
    }
});
