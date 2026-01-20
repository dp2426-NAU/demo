/**
 * Run:
 *   # mac/linux
 *   export KSENSE_API_KEY="YOUR_KEY"
 *   node index.js
 *
 *   # windows powershell
 *   setx KSENSE_API_KEY "YOUR_KEY"
 *   node index.js
 */

const API_KEY = process.env.KSENSE_API_KEY;
const BASE_URL = "https://assessment.ksensetech.com/api";

if (!API_KEY) {
  throw new Error(
    "Missing KSENSE_API_KEY env var. Set it before running."
  );
}

// ---------- UTIL ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRetry(
  url,
  {
    method = "GET",
    body = undefined,
    headers = {},
    retries = 6,
    timeoutMs = 15000,
  } = {}
) {
  for (let attempt = 0; attempt < retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(url, {
        method,
        headers: {
          "x-api-key": API_KEY,
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      // Retry on rate limit or transient server errors
      if (!res.ok) {
        const retryable = res.status === 429 || (res.status >= 500 && res.status <= 599);
        const text = await res.text().catch(() => "");
        if (!retryable) {
          throw new Error(`HTTP ${res.status} ${res.statusText} - ${text}`);
        }
        throw new Error(`Retryable HTTP ${res.status} - ${text}`);
      }

      return await res.json();
    } catch (err) {
      const isLast = attempt === retries - 1;
      if (isLast) throw err;

      // Exponential backoff with a little jitter
      const backoff = Math.min(8000, 500 * 2 ** attempt) + Math.floor(Math.random() * 250);
      await sleep(backoff);
    } finally {
      clearTimeout(timer);
    }
  }
}

// ---------- FETCH PATIENTS ----------
async function fetchAllPatients() {
  const allPatients = [];
  let page = 1;
  const limit = 20;

  while (true) {
    console.log(`Fetching page ${page}`);
    const result = await fetchWithRetry(
      `${BASE_URL}/patients?page=${page}&limit=${limit}`
    );

    const data = Array.isArray(result?.data) ? result.data : [];
    allPatients.push(...data);

    const hasNext = result?.pagination?.hasNext === true;
    if (!hasNext) break;

    page++;
  }

  console.log("Total patients fetched:", allPatients.length);
  return allPatients;
}

// ---------- SCORING ----------
function isNumber(v) {
  return v !== null && v !== undefined && v !== "" && !Number.isNaN(Number(v));
}

function bpScore(bp) {
  if (typeof bp !== "string") return { score: 0, valid: false };

  const cleaned = bp.trim();
  const parts = cleaned.split("/").map((x) => x.trim());
  if (parts.length !== 2) return { score: 0, valid: false };

  const s = Number(parts[0]);
  const d = Number(parts[1]);
  if (!isNumber(s) || !isNumber(d)) return { score: 0, valid: false };

  if (s >= 140 || d >= 90) return { score: 4, valid: true };
  if (s >= 130 || d >= 80) return { score: 3, valid: true };
  if (s >= 120 && d < 80) return { score: 2, valid: true };
  if (s < 120 && d < 80) return { score: 1, valid: true };

  return { score: 0, valid: false };
}

function tempScore(t) {
  if (!isNumber(t)) return { score: 0, valid: false };
  const temp = Number(t);
  if (temp >= 101) return { score: 2, valid: true };
  if (temp >= 99.6) return { score: 1, valid: true };
  return { score: 0, valid: true };
}

function ageScore(a) {
  if (!isNumber(a)) return { score: 0, valid: false };
  const age = Number(a);
  if (age > 65) return { score: 2, valid: true };
  return { score: 1, valid: true };
}

// ---------- MAIN ----------
async function main() {
  const patients = await fetchAllPatients();

  const highRisk = new Set();
  const fever = new Set();
  const dataIssues = new Set();

  for (const p of patients) {
    const id = p?.patient_id;
    if (!id) continue; // skip if no id

    const bp = bpScore(p?.blood_pressure);
    const temp = tempScore(p?.temperature);
    const age = ageScore(p?.age);

    if (!bp.valid || !temp.valid || !age.valid) {
      dataIssues.add(id);
    }

    // fever threshold (>= 99.6)
    if (temp.valid && Number(p.temperature) >= 99.6) {
      fever.add(id);
    }

    const total = bp.score + temp.score + age.score;
    if (total >= 4) {
      highRisk.add(id);
    }
  }

  const payload = {
    high_risk_patients: [...highRisk],
    fever_patients: [...fever],
    data_quality_issues: [...dataIssues],
  };

  console.log("\n=== FINAL LISTS ===");
  console.log("High Risk Patients:", payload.high_risk_patients);
  console.log("Fever Patients:", payload.fever_patients);
  console.log("Data Quality Issues:", payload.data_quality_issues);

  return payload;
}

// ---------- SUBMIT ----------
async function submitAssessment(payload) {
  const result = await fetchWithRetry(`${BASE_URL}/submit-assessment`, {
    method: "POST",
    body: payload,
  });

  console.log("\n=== SUBMISSION RESULT ===");
  console.log(JSON.stringify(result, null, 2));
}

main().then(submitAssessment).catch((e) => {
  console.error("FAILED:", e?.message || e);
  process.exitCode = 1;
});
