// خادم وسائط school: يعطي روابط رفع ومشاهدة مؤقتة بعد التحقق من Firebase
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const admin = require("firebase-admin");
const { S3Client, PutObjectCommand, GetObjectCommand, PutBucketCorsCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

const MAX_MB = 300;
const need = ["FIREBASE_SERVICE_ACCOUNT", "S3_ENDPOINT", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET"];
const missing = need.filter((k) => !process.env[k]);

const app = express();
app.use(cors());
app.use(express.json({ limit: "20kb" }));
app.get("/", (req, res) => res.json({ ok: missing.length === 0, missing }));

let db, auth, s3;
if (!missing.length) {
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  db = admin.firestore();
  auth = admin.auth();
  s3 = new S3Client({
    region: process.env.S3_REGION || "us-east-2",
    endpoint: process.env.S3_ENDPOINT,
    forcePathStyle: true,
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY },
  });
  // السماح بالرفع من المتصفح
  s3.send(new PutBucketCorsCommand({
    Bucket: process.env.S3_BUCKET,
    CORSConfiguration: { CORSRules: [{ AllowedOrigins: ["*"], AllowedMethods: ["GET", "PUT", "HEAD"], AllowedHeaders: ["*"], ExposeHeaders: ["ETag"], MaxAgeSeconds: 3600 }] },
  })).catch((e) => console.warn("cors:", e.message));
}

async function user(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
  if (!m) return null;
  try { return await auth.verifyIdToken(m[1]); } catch (e) { return null; }
}

// المعلم المربوط بحساب Firebase
async function staffTid(uid) {
  const s = await db.doc("staff/" + uid).get();
  return s.exists ? s.data().tid : null;
}

// يعيد مفتاح الفيديو إن كان للمستخدم حق المشاهدة
async function videoKey(uid, tid, lk) {
  const snap = await db.doc("lessons/" + tid + "_" + lk).get();
  if (!snap.exists) return null;
  const d = snap.data();
  let key = "";
  try { key = JSON.parse(d.json).vkey || ""; } catch (e) {}
  if (!key || !key.startsWith("school/" + tid + "/")) return null;
  if (d.free === true) return key;
  if ((await staffTid(uid)) === tid) return key;
  const acc = await db.doc("access/" + uid + "_" + tid).get();
  const u = acc.exists ? acc.data().u || {} : {};
  const now = Date.now();
  if ((u.book || 0) > now || (u[d.unit] || 0) > now) return key;
  return null;
}

app.post("/upload-url", async (req, res) => {
  try {
    const u = await user(req);
    if (!u) return res.status(401).json({ error: "auth" });
    const tid = await staffTid(u.uid);
    if (tid === null) return res.status(403).json({ error: "not-teacher" });
    const type = String(req.body.type || "");
    const size = Number(req.body.size);
    if (!/^video\//.test(type)) return res.status(400).json({ error: "type" });
    if (!(size > 0) || size > MAX_MB * 1048576) return res.status(400).json({ error: "size", maxMB: MAX_MB });
    const ext = (type.split("/")[1] || "mp4").replace(/[^a-z0-9]/gi, "").slice(0, 5) || "mp4";
    const key = "school/" + tid + "/" + crypto.randomUUID() + "." + ext;
    const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key, ContentType: type, ContentLength: size }), { expiresIn: 1800 });
    res.json({ url, key });
  } catch (e) { console.error(e); res.status(500).json({ error: "server" }); }
});

app.post("/watch-url", async (req, res) => {
  try {
    const u = await user(req);
    if (!u) return res.status(401).json({ error: "auth" });
    const tid = Number(req.body.tid), lk = String(req.body.lk || "");
    if (!tid || !/^\d+_\d+$/.test(lk)) return res.status(400).json({ error: "args" });
    const key = await videoKey(u.uid, tid, lk);
    if (!key) return res.status(403).json({ error: "no-access" });
    const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }), { expiresIn: 7200 });
    res.json({ url });
  } catch (e) { console.error(e); res.status(500).json({ error: "server" }); }
});

app.listen(process.env.PORT || 3000, () => console.log("school-media up", missing.length ? "missing: " + missing.join() : ""));
