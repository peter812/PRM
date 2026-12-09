import fs from "fs";
import os from "os";
import path from "path";
import { describe, expect, it } from "vitest";
import { parseSmsBackup, parseSmsBackupStream } from "../server/sms-import";
import { newUploadName } from "../server/upload-names";

// Owner's phone is +1 509 555 0100; counterparts are 0101..0103
const OWNER = "+15095550100";
const A = "+15095550101";
const B = "+15095550102";
const C = "+15095550103";

const mms = (box: 1 | 2, date: number, text: string, addrs: Array<[137 | 151 | 130, string]>) =>
  `<mms date="${date}" msg_box="${box}" address="${addrs.map(([, a]) => a).filter((a) => a !== OWNER).join("~")}">` +
  `<parts><part ct="text/plain" text="${text}" /></parts>` +
  `<addrs>${addrs.map(([t, a]) => `<addr address="${a}" type="${t}" charset="106" />`).join("")}</addrs></mms>`;

const backup = (...els: string[]) => `<?xml version='1.0'?><smses count="${els.length}">${els.join("")}</smses>`;

describe("parseSmsBackup MMS addressing", () => {
  it("puts sent and received 1:1 MMS in the same thread", () => {
    const { threads, ownerPhone } = parseSmsBackup(
      backup(
        // Sent first, so owner discovery can't rely on a received message
        mms(2, 1000, "hi", [[137, OWNER], [151, A]]),
        mms(1, 2000, "hey", [[137, A], [151, OWNER]])
      )
    );
    expect(ownerPhone).toBe("15095550100");
    expect(threads).toHaveLength(1);
    expect(threads[0].addresses).toEqual(["15095550101"]);
    expect(threads[0].messages.map((m) => [m.content, m.isOwner, m.senderAddress])).toEqual([
      ["hi", true, null],
      ["hey", false, "15095550101"],
    ]);
  });

  it("puts sent and received group MMS in the same thread", () => {
    const { threads } = parseSmsBackup(
      backup(
        mms(2, 1000, "to all", [[137, OWNER], [151, A], [151, B], [151, C]]),
        mms(1, 2000, "from B", [[130, A], [130, C], [137, B], [151, OWNER]])
      )
    );
    expect(threads).toHaveLength(1);
    expect(threads[0].addresses).toEqual(["15095550101", "15095550102", "15095550103"]);
    expect(threads[0].messages.map((m) => m.senderAddress)).toEqual([null, "15095550102"]);
  });

  it("never files sent messages under the owner's own number", () => {
    const { threads } = parseSmsBackup(
      backup(
        mms(1, 1000, "a", [[137, A], [151, OWNER]]),
        mms(2, 2000, "b", [[137, OWNER], [151, B]]),
        mms(2, 3000, "c", [[137, OWNER], [151, A]])
      )
    );
    expect(threads.map((t) => t.key).sort()).toEqual(["15095550101", "15095550102"]);
  });
});

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PDF = Buffer.from("%PDF-1.4 test");

const mediaMms = (date: number, parts: string) =>
  `<mms date="${date}" msg_box="1" address="${A}"><parts>${parts}</parts>` +
  `<addrs><addr address="${A}" type="137" /><addr address="${OWNER}" type="151" /></addrs></mms>`;
const part = (ct: string, data: Buffer, cl: string) => `<part ct="${ct}" cl="${cl}" data="${data.toString("base64")}" />`;

describe("parseSmsBackup MMS attachments", () => {
  const xml = backup(
    mediaMms(
      1000,
      `<part ct="application/smil" text="&lt;smil/&gt;" />` + part("image/jpeg", JPEG, "IMG_1.jpg") + part("application/pdf", PDF, "doc.pdf")
    ),
    mediaMms(5000, part("image/jpeg", JPEG, "IMG_1.jpg"))
  );

  it("lists every attachment but the layout part, keeping media-only messages", () => {
    const [thread] = parseSmsBackup(xml).threads;
    expect(thread.messages).toHaveLength(2);
    const [first] = thread.messages;
    expect(first.content).toBeNull();
    expect(first.media.map((m) => [m.contentType, m.fileName, m.sizeBytes, m.filePath])).toEqual([
      ["image/jpeg", "IMG_1.jpg", JPEG.length, undefined],
      ["application/pdf", "doc.pdf", PDF.length, undefined],
    ]);
  });

  it("decodes attachments to disk once per content, only for kept dates", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sms-media-test-"));
    try {
      const xmlPath = path.join(dir, "backup.xml");
      fs.writeFileSync(xmlPath, xml);
      const mediaDir = path.join(dir, "media");
      const { threads } = await parseSmsBackupStream(xmlPath, { mediaDir, keepMediaFor: (d) => d.getTime() < 3000 });
      const [early, late] = threads[0].messages;
      expect(fs.readFileSync(early.media[0].filePath!)).toEqual(JPEG);
      expect(fs.readFileSync(early.media[1].filePath!)).toEqual(PDF);
      expect(late.media[0].filePath).toBeUndefined();
      expect(fs.readdirSync(mediaDir)).toHaveLength(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("file uploads", () => {
  it("stores any safe type under files/, keeping a harmless extension", () => {
    expect(newUploadName("file", "doc.pdf", "application/pdf").key).toMatch(/^files\/.+\.pdf$/);
    expect(newUploadName("file", "page.html", "application/pdf").key).toMatch(/\.bin$/);
    expect(() => newUploadName("file", "x.html", "text/html")).toThrow();
    expect(() => newUploadName("file", "x.svg", "image/svg+xml")).toThrow();
  });
});
