// oxlint-disable effecttsgo/node-builtin-import -- A standalone script that runs the compiled Swift.
// Opens with the phone's code what the machine's code sealed. Run it with run-ios.sh.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";

import { sealPush } from "@t3tools/shared/sealedPush";

const opener = process.argv[2];
if (!opener) throw new Error("usage: interop.mts <opener>");
const run = (...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(opener, args).toString().trim();
const makeKeys = () => {
  const [privateKey = "", p256dh = "", auth = ""] = run("keys").split(" ");
  return { privateKey, p256dh, auth };
};
const opened = (text: string) => `opened ${Buffer.from(text).toString("base64url")}`.trimEnd();

const phone = makeKeys();
const other = makeKeys();
const texts = ["hello", "Größe 日本語 🚀", "x".repeat(2048), "ends in a zero\0", "2 \u0002"];
for (const text of texts) {
  const answer = run("open", phone.privateKey, phone.auth, await sealPush(text, phone));
  NodeAssert.equal(answer, opened(text));
}

const sealed = await sealPush("secret", phone);
const change = (index: number) =>
  sealed.slice(0, index) + (sealed[index] === "A" ? "B" : "A") + sealed.slice(index + 1);
const damaged = {
  salt: change(3),
  "sender's key": change(60),
  text: change(500),
  tag: change(sealed.length - 3),
  "cut short": sealed.slice(0, 1000),
  "header only": sealed.slice(0, 115),
  "not base64url": "!!!!",
  "too long": "A".repeat(5000),
  empty: "",
};
for (const [name, message] of Object.entries(damaged)) {
  NodeAssert.equal(run("open", phone.privateKey, phone.auth, message), "refused", name);
}
NodeAssert.equal(run("open", other.privateKey, phone.auth, sealed), "refused", "another key");
NodeAssert.equal(run("open", phone.privateKey, other.auth, sealed), "refused", "another secret");

// RFC 8291, appendix A.
const rfc = run(
  "open",
  "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  "BTBZMqHH6r4Tts7J_aSIgg",
  "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
);
NodeAssert.equal(rfc, opened("When I grow up, I want to be a watermelon"));
console.log(`ok: ${texts.length + Object.keys(damaged).length + 3} messages`);
