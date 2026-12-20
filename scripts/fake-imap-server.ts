// Local testing only: serves a small fictional mailbox on 127.0.0.1.
import { sampleMailbox, startFakeImap } from "../test/fake-imap.ts";
const port = Number(process.argv[2] ?? 14300);
const s = await startFakeImap(sampleMailbox(), port);
console.log(`fake IMAP on 127.0.0.1:${s.port}`);
process.on("SIGTERM", () => { console.log(s.log.join("\n")); process.exit(0); });
