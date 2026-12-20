// Stand-in SMTP server for a fully local run (no encryption, local only). Usage:
//   node --experimental-strip-types scripts/fake-smtp-server.ts 2525
import { startFakeSmtp } from "../test/fake-smtp.ts";
const _p = process.argv[2];
const s = await startFakeSmtp({ user: "tester@icloud.com", pass: "app-pass-1234", offerStartTls: false, port: Number(process.argv[2] ?? 2525) });
console.log(`fake SMTP on ${s.port}`);
setInterval(() => { for (const m of s.mail.splice(0)) console.log("RECEIVED", JSON.stringify(m)); }, 200);
