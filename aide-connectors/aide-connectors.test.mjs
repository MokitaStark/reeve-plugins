import { describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { parseICSEvents, parseRSSItems, slots, tools, verifyWebhookHmac } from "./index.mjs";

describe("aide-connectors official plugin", () => {
  test("parses RSS 2.0 and Atom 1.0 feeds", () => {
    const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>Tech</title>
      <item><guid>id-1</guid><title>Reeve M4</title><link>https://example.com/m4</link><description><![CDATA[<p>Sandbox <b>ready</b></p>]]></description></item>
    </channel></rss>`;
    const rssItems = parseRSSItems(rss, 5);
    expect(rssItems).toHaveLength(1);
    expect(rssItems[0].title).toBe("Reeve M4");
    expect(rssItems[0].summary).toContain("Sandbox ready");

    const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>atom-1</id><title>Release</title><link href="https://example.com/r1"/><summary>Notes</summary></entry></feed>`;
    const atomItems = parseRSSItems(atom, 5);
    expect(atomItems).toHaveLength(1);
    expect(atomItems[0].format).toBe("atom");
    expect(atomItems[0].link).toBe("https://example.com/r1");
  });

  test("parses RFC 5545 ICS calendar with folded lines", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:ev-100",
      "SUMMARY:架构评审",
      "DTSTART:20261207T020000Z",
      "DTEND:20261207T030000Z",
      "DESCRIPTION:第一行内容",
      " 续行补充",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const events = parseICSEvents(ics, 10);
    expect(events).toHaveLength(1);
    expect(events[0].uid).toBe("ev-100");
    expect(events[0].description).toBe("第一行内容续行补充");
  });

  test("verifies GitHub and Slack HMAC-SHA256 webhook signatures", () => {
    const secret = "top-secret-key";
    const body = JSON.stringify({ action: "completed" });
    const ghSig = "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
    expect(verifyWebhookHmac({ provider: "github", secret, payload: body, signature: ghSig })).toBe(true);
    expect(verifyWebhookHmac({ provider: "github", secret, payload: body, signature: "sha256=deadbeef" })).toBe(false);

    const ts = "1733500000";
    const slackSig = "v0=" + crypto.createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex");
    expect(verifyWebhookHmac({ provider: "slack", secret, payload: body, signature: slackSig, timestamp: ts })).toBe(true);
  });

  test("renders right_panel slot cleanly", async () => {
    const res = await slots["aide-connectors-hub"].render({ config: { DEFAULT_RSS_URL: "https://example.com/rss" } });
    expect(res.badgeText).toBe("连接器");
    expect(res.view.type).toBe("column");
    const toolRes = await tools.verify_webhook_signature({
      provider: "reeve",
      secret: "abc",
      payload: "hello",
      signature: "sha256=" + crypto.createHmac("sha256", "abc").update("hello").digest("hex"),
    });
    expect(toolRes.valid).toBe(true);
  });
});
