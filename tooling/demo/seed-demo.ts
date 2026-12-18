/**
 * Synthetic demo seed.
 *
 * Every name, identifier, email and phone number below is invented. Nothing
 * here describes a real person or record. Emails use the reserved
 * `demo.carebridge.test` domain (RFC 6761 `.test`), MRNs are `DEMO-000n`, and
 * phone numbers are 555-01xx.
 *
 * Safety: this file refuses to run unless the target is the disposable demo
 * database (see ./guard.ts). The guard runs here independently of the
 * launcher, so running this file directly is equally safe.
 *
 * Run (normally via `pnpm demo`):
 *   DATABASE_URL=... PHI_ENCRYPTION_KEY=... PHI_HMAC_KEY=... \
 *     node --import tsx tooling/demo/seed-demo.ts
 */

import crypto from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import * as schema from "@carebridge/db-schema";
import { hmacForIndex } from "@carebridge/db-schema";
import {
  DEMO_DB_MARKER_QUERY,
  assertDemoGuard,
} from "./guard.js";

const DEMO_EMAIL_DOMAIN = "demo.carebridge.test";

const uuid = () => crypto.randomUUID();
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();
const now = () => new Date().toISOString();

/**
 * ISO timestamp `offsetDays` from today at the given LOCAL clock time of the
 * machine running the seed, so the schedule shows normal clinic hours in a
 * browser on the same timezone (the Playwright run pins its browser to it).
 */
function atLocal(offsetDays: number, hour: number, minute = 0): string {
  const d = new Date(Date.now() + offsetDays * DAY);
  d.setHours(hour, minute, 0, 0);
  return d.toISOString();
}

/** Same scrypt format as services/auth/src/password.ts. */
function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) return reject(err);
      resolve(`scrypt:${salt.toString("hex")}:${key.toString("hex")}`);
    });
  });
}

const WORDS = ["amber", "birch", "cedar", "dune", "ember", "fjord", "grove", "harbor", "iris", "juniper", "kelp", "lumen", "maple", "nectar", "onyx", "pebble"];
function generatePassword(): string {
  const pick = () => WORDS[crypto.randomInt(WORDS.length)]!;
  return `${pick()}-${pick()}-${crypto.randomInt(1000, 10000)}`;
}

function field(key: string, label: string, value: string | string[], type: "text" | "textarea" | "multiselect" = "textarea") {
  return { key, label, value, field_type: type, source: "new_entry" as const };
}

async function seed() {
  const databaseUrl = process.env.DATABASE_URL;
  const guardBase = {
    databaseUrl,
    nodeEnv: process.env.NODE_ENV,
    databaseMode: process.env.DATABASE_MODE,
  };
  assertDemoGuard({ ...guardBase, phase: "preflight" });

  const client = postgres(databaseUrl!, { max: 1 });
  try {
    const [row] = await client.unsafe(DEMO_DB_MARKER_QUERY);
    assertDemoGuard({
      ...guardBase,
      marker: (row?.marker as string | null | undefined) ?? null,
      phase: "full",
    });

    const db = drizzle(client, { schema });

    const existing = await db.select({ id: schema.users.id }).from(schema.users).limit(1);
    if (existing.length > 0) {
      throw new Error(
        "The demo database already has users. Reset it with `pnpm demo:down` and start again.",
      );
    }

    const password = process.env.DEMO_PASSWORD || generatePassword();
    const passwordHash = await hashPassword(password);

    // ─── Clinicians ────────────────────────────────────────────────
    const drAvery = uuid();
    const drQuinn = uuid();
    const nurseNora = uuid();
    const juniperUser = uuid();

    const mkUser = (id: string, local: string, name: string, role: string, extra: Record<string, unknown> = {}) => ({
      id,
      email: `${local}@${DEMO_EMAIL_DOMAIN}`,
      password_hash: passwordHash,
      name,
      role,
      is_active: true,
      created_at: daysAgo(120),
      updated_at: now(),
      ...extra,
    });

    await db.insert(schema.users).values([
      mkUser(drAvery, "avery.placeholder", "Dr. Avery Placeholder", "physician", { specialty: "Hematology/Oncology", department: "Oncology" }),
      mkUser(drQuinn, "quinn.specimen", "Dr. Quinn Specimen", "specialist", { specialty: "Neurology", department: "Neurology" }),
      mkUser(nurseNora, "nora.fictional", "Nora Fictional, RN", "nurse", { department: "Oncology" }),
      mkUser(juniperUser, "juniper.sample", "Juniper Sample", "patient"),
    ]);

    // ─── Patients ──────────────────────────────────────────────────
    const juniper = uuid();
    const thistle = uuid();
    const basil = uuid();
    const wren = uuid();

    const mkPatient = (
      id: string,
      name: string,
      dob: string,
      sex: string,
      mrn: string,
      diagnosis: string,
      notes: string | null,
      allergyStatus: string,
      ageDays: number,
      extra: Record<string, unknown> = {},
    ) => ({
      id,
      name,
      date_of_birth: dob,
      biological_sex: sex,
      diagnosis,
      notes,
      mrn,
      mrn_hmac: hmacForIndex(mrn),
      primary_provider_id: drAvery,
      allergy_status: allergyStatus,
      created_at: daysAgo(ageDays),
      updated_at: now(),
      ...extra,
    });

    await db.insert(schema.patients).values([
      mkPatient(juniper, "Juniper Sample", "1961-04-09", "female", "DEMO-0001",
        "Stage III colon adenocarcinoma, left leg DVT",
        "Fictional demo patient. Cancer-associated clotting risk; on enoxaparin.",
        "known", 110, { weight_kg: 68, emergency_contact_name: "Rowan Sample", emergency_contact_phone: "555-0101" }),
      mkPatient(thistle, "Thistle Exemplar", "1955-11-23", "male", "DEMO-0002",
        "Stage IV lung adenocarcinoma, pulmonary embolism",
        "Fictional demo patient. No open flags: use this chart for the live headache demonstration.",
        "none_known", 75, { weight_kg: 81, emergency_contact_name: "Linden Exemplar", emergency_contact_phone: "555-0102" }),
      mkPatient(basil, "Basil Mockingbird", "1970-02-14", "male", "DEMO-0003",
        "Type 2 diabetes, hypertension", null, "known", 200,
        { weight_kg: 92, emergency_contact_name: "Sage Mockingbird", emergency_contact_phone: "555-0103" }),
      mkPatient(wren, "Wren Fabricated", "1988-07-30", "female", "DEMO-0004",
        "Mild persistent asthma", null, "known", 150,
        { weight_kg: 61, emergency_contact_name: "Ash Fabricated", emergency_contact_phone: "555-0104" }),
    ]);

    // Deferred link: users.patient_id references patients (see tooling/seed #1245).
    await db.update(schema.users).set({ patient_id: juniper }).where(eq(schema.users.id, juniperUser));

    // ─── Care teams (RBAC scoping + display) ───────────────────────
    const assign = (user: string, patient: string, role: string, ago: number) =>
      ({ id: uuid(), user_id: user, patient_id: patient, role, assigned_at: daysAgo(ago) });
    await db.insert(schema.careTeamAssignments).values([
      assign(drAvery, juniper, "attending", 110), assign(drQuinn, juniper, "consulting", 3), assign(nurseNora, juniper, "nursing", 110),
      assign(drAvery, thistle, "attending", 75), assign(drQuinn, thistle, "consulting", 40), assign(nurseNora, thistle, "nursing", 75),
      assign(drAvery, basil, "attending", 200),
      assign(drAvery, wren, "attending", 150), assign(nurseNora, wren, "nursing", 150),
    ]);
    const member = (patient: string, provider: string, role: string, specialty: string | null, ago: number) =>
      ({ id: uuid(), patient_id: patient, provider_id: provider, role, specialty, is_active: true, started_at: daysAgo(ago), created_at: daysAgo(ago) });
    await db.insert(schema.careTeamMembers).values([
      member(juniper, drAvery, "primary", "Hematology/Oncology", 110),
      member(juniper, drQuinn, "specialist", "Neurology", 3),
      member(juniper, nurseNora, "nurse", null, 110),
      member(thistle, drAvery, "primary", "Hematology/Oncology", 75),
      member(thistle, drQuinn, "specialist", "Neurology", 40),
      member(thistle, nurseNora, "nurse", null, 75),
      member(basil, drAvery, "primary", "Hematology/Oncology", 200),
      member(wren, drAvery, "primary", "Hematology/Oncology", 150),
      member(wren, nurseNora, "nurse", null, 150),
    ]);

    // ─── Diagnoses ─────────────────────────────────────────────────
    const dx = (patient: string, icd: string, description: string, onsetDaysAgo: number, by: string) =>
      ({ id: uuid(), patient_id: patient, icd10_code: icd, description, status: "active", onset_date: daysAgo(onsetDaysAgo).slice(0, 10), diagnosed_by: by, created_at: daysAgo(onsetDaysAgo) });
    await db.insert(schema.diagnoses).values([
      dx(juniper, "C18.9", "Malignant neoplasm of colon, Stage III (adenocarcinoma)", 100, drAvery),
      dx(juniper, "I82.402", "Acute deep vein thrombosis, left lower extremity", 38, drAvery),
      dx(thistle, "C34.90", "Malignant neoplasm of lung, Stage IV (adenocarcinoma)", 70, drAvery),
      dx(thistle, "I26.99", "Pulmonary embolism without acute cor pulmonale", 30, drAvery),
      dx(basil, "E11.9", "Type 2 diabetes mellitus without complications", 900, drAvery),
      dx(basil, "I10", "Essential hypertension", 1200, drAvery),
      dx(wren, "J45.30", "Mild persistent asthma, uncomplicated", 700, drAvery),
    ]);

    await db.insert(schema.allergies).values([
      { id: uuid(), patient_id: juniper, allergen: "Sulfa drugs", reaction: "Rash", severity: "moderate", verification_status: "confirmed", created_at: daysAgo(110) },
      { id: uuid(), patient_id: basil, allergen: "Penicillin", reaction: "Hives", severity: "moderate", verification_status: "confirmed", created_at: daysAgo(200) },
      { id: uuid(), patient_id: wren, allergen: "Latex", reaction: "Contact dermatitis", severity: "mild", verification_status: "confirmed", created_at: daysAgo(150) },
    ]);

    // ─── Medications ───────────────────────────────────────────────
    const med = (patient: string, name: string, brand: string | null, dose: number, unit: string, route: string, freq: string, startedAgo: number, prescriber: string, prescriberName: string) => ({
      id: uuid(), patient_id: patient, name, brand_name: brand, dose_amount: dose, dose_unit: unit, route, frequency: freq,
      status: "active", started_at: daysAgo(startedAgo), prescribed_by: prescriberName, ordering_provider_id: prescriber,
      source_system: "internal", created_at: daysAgo(startedAgo), updated_at: daysAgo(startedAgo),
    });
    await db.insert(schema.medications).values([
      med(juniper, "Capecitabine", "Xeloda", 1000, "mg", "oral", "twice daily", 80, drAvery, "Dr. Placeholder"),
      med(juniper, "Enoxaparin", "Lovenox", 70, "mg", "subcutaneous", "every 12 hours", 36, drAvery, "Dr. Placeholder"),
      med(juniper, "Ondansetron", "Zofran", 8, "mg", "oral", "every 8 hours PRN", 80, drAvery, "Dr. Placeholder"),
      med(thistle, "Pemetrexed", "Alimta", 500, "mg", "intravenous", "every 21 days", 60, drAvery, "Dr. Placeholder"),
      med(thistle, "Apixaban", "Eliquis", 5, "mg", "oral", "twice daily", 28, drAvery, "Dr. Placeholder"),
      med(basil, "Metformin", "Glucophage", 500, "mg", "oral", "twice daily", 900, drAvery, "Dr. Placeholder"),
      med(basil, "Lisinopril", "Zestril", 10, "mg", "oral", "once daily", 1100, drAvery, "Dr. Placeholder"),
      med(wren, "Albuterol", "ProAir", 90, "mcg", "inhaled", "every 4 hours PRN", 600, drAvery, "Dr. Placeholder"),
    ]);

    // ─── Vitals ────────────────────────────────────────────────────
    const vitalSet = (patient: string, nurse: string, ago: number, sys: number, dia: number, hr: number, spo2: number, temp: number) => [
      { id: uuid(), patient_id: patient, recorded_at: daysAgo(ago), type: "blood_pressure", loinc_code: "85354-9", value_primary: sys, value_secondary: dia, unit: "mmHg", provider_id: nurse, source_system: "internal", created_at: daysAgo(ago) },
      { id: uuid(), patient_id: patient, recorded_at: daysAgo(ago), type: "heart_rate", loinc_code: "8867-4", value_primary: hr, unit: "bpm", provider_id: nurse, source_system: "internal", created_at: daysAgo(ago) },
      { id: uuid(), patient_id: patient, recorded_at: daysAgo(ago), type: "o2_sat", loinc_code: "59408-5", value_primary: spo2, unit: "%", provider_id: nurse, source_system: "internal", created_at: daysAgo(ago) },
      { id: uuid(), patient_id: patient, recorded_at: daysAgo(ago), type: "temperature", loinc_code: "8310-5", value_primary: temp, unit: "°F", provider_id: nurse, source_system: "internal", created_at: daysAgo(ago) },
    ];
    await db.insert(schema.vitals).values([
      ...vitalSet(juniper, nurseNora, 9, 128, 80, 82, 97, 98.2),
      ...vitalSet(juniper, nurseNora, 2, 142, 88, 90, 96, 98.6),
      ...vitalSet(thistle, nurseNora, 4, 118, 74, 96, 94, 98.1),
      ...vitalSet(basil, drAvery, 14, 136, 84, 78, 98, 98.4),
      ...vitalSet(wren, nurseNora, 20, 112, 70, 72, 99, 98.0),
    ]);

    // ─── Labs ──────────────────────────────────────────────────────
    const panel = async (patient: string, name: string, ago: number, results: Array<[string, string, number, string, number, number, string?]>) => {
      const id = uuid();
      await db.insert(schema.labPanels).values({
        id, patient_id: patient, panel_name: name, ordered_by: "Dr. Placeholder",
        collected_at: daysAgo(ago), reported_at: daysAgo(ago), ordering_provider_id: drAvery,
        source_system: "internal", created_at: daysAgo(ago),
      });
      await db.insert(schema.labResults).values(
        results.map(([test_name, test_code, value, unit, reference_low, reference_high, flag]) => ({
          id: uuid(), panel_id: id, test_name, test_code, value, unit, reference_low, reference_high, ...(flag ? { flag } : {}), created_at: daysAgo(ago),
        })),
      );
    };
    await panel(juniper, "CBC", 3, [
      ["WBC", "6690-2", 3.9, "K/uL", 4.5, 11.0, "L"],
      ["Hemoglobin", "718-7", 10.4, "g/dL", 12.0, 17.5, "L"],
      ["Platelets", "777-3", 205, "K/uL", 150, 400],
      ["ANC", "751-8", 1.9, "K/uL", 1.5, 8.0],
    ]);
    await panel(juniper, "Coagulation", 3, [
      ["D-Dimer", "48066-5", 720, "ng/mL", 0, 500, "H"],
      ["PT", "5902-2", 12.2, "sec", 11, 13.5],
      ["INR", "6301-6", 1.0, "", 0.8, 1.2],
    ]);
    await panel(thistle, "CBC", 6, [
      ["WBC", "6690-2", 5.1, "K/uL", 4.5, 11.0],
      ["Hemoglobin", "718-7", 11.2, "g/dL", 13.5, 17.5, "L"],
      ["Platelets", "777-3", 178, "K/uL", 150, 400],
    ]);
    await panel(basil, "Hemoglobin A1c", 21, [
      ["Hemoglobin A1c", "4548-4", 7.4, "%", 4.0, 5.6, "H"],
    ]);
    await panel(basil, "Basic Metabolic Panel", 21, [
      ["Glucose", "2345-7", 148, "mg/dL", 70, 99, "H"],
      ["Creatinine", "2160-0", 0.9, "mg/dL", 0.7, 1.3],
      ["Potassium", "2823-3", 4.3, "mmol/L", 3.5, 5.1],
    ]);
    await panel(wren, "Basic Metabolic Panel", 40, [
      ["Glucose", "2345-7", 88, "mg/dL", 70, 99],
      ["Creatinine", "2160-0", 0.8, "mg/dL", 0.6, 1.1],
    ]);

    // ─── Patient-reported symptom (Juniper, the story trigger) ─────
    const headacheObsId = uuid();
    await db.insert(schema.patientObservations).values({
      id: headacheObsId, patient_id: juniper, observation_type: "neurological",
      description: "New headache behind my eyes that started two days ago. Worse in the morning, and ibuprofen is not helping.",
      structured_data: { location: "behind the eyes", severity: 6, duration: "2 days", frequency: "constant" },
      severity_self_assessment: "moderate", created_at: daysAgo(2), updated_at: daysAgo(2),
    });

    // ─── Preseeded open clinical flag (no LLM needed) ──────────────
    // Same content the deterministic rule emits (see
    // services/ai-oversight/src/rules/cross-specialty.ts).
    await db.insert(schema.clinicalFlags).values({
      id: uuid(), patient_id: juniper, source: "rules", rule_id: "ONCO-VTE-NEURO-001",
      severity: "critical", requires_human_review: true, category: "cross-specialty",
      summary: "Cancer patient with VTE history presents with new neurological symptom — elevated stroke risk",
      rationale:
        "Cancer-associated hypercoagulable state with established VTE history indicates elevated risk for cerebral thrombotic events. " +
        "New neurological symptoms require urgent evaluation to rule out stroke or cerebral venous sinus thrombosis. " +
        "Note: IVC filters protect against PE but do NOT mitigate arterial or cerebral thrombotic risk.",
      suggested_action:
        "Urgent neurological evaluation recommended. Consider CT head / CT angiography to rule out acute cerebral event. " +
        "Note: patient is on anticoagulation — assess hemorrhagic risk before neuroimaging contrast and interventions.",
      notify_specialties: ["neurology", "hematology"],
      trigger_event_ids: [headacheObsId], status: "open", escalation_count: 0,
      created_at: daysAgo(2),
    });

    // ─── Clinical notes ────────────────────────────────────────────
    const soap = (cc: string, subj: string, obj: string, assess: string, plan: string) => [
      { key: "subjective", label: "Subjective", fields: [field("chief_complaint", "Chief complaint", cc, "text"), field("history_of_present_illness", "History of present illness", subj)] },
      { key: "objective", label: "Objective", fields: [field("exam", "Exam and data", obj)] },
      { key: "assessment", label: "Assessment", fields: [field("assessment", "Assessment", assess)] },
      { key: "plan", label: "Plan", fields: [field("plan", "Plan", plan)] },
    ];
    await db.insert(schema.clinicalNotes).values([
      {
        id: uuid(), patient_id: juniper, provider_id: drAvery, template_type: "progress", status: "signed",
        sections: soap(
          "Cycle 3 chemotherapy follow-up",
          "Tolerating capecitabine with mild fatigue and occasional nausea controlled with ondansetron. Calf swelling has improved on enoxaparin.",
          "Vitals stable. Left calf circumference down from last visit. No focal deficits.",
          "Stage III colon adenocarcinoma on adjuvant capecitabine. Left leg DVT improving on anticoagulation.",
          "Continue capecitabine and enoxaparin. Repeat CBC and coagulation panel in two weeks. Return in four weeks.",
        ),
        version: 1, signed_at: daysAgo(14), signed_by: drAvery, source_system: "internal", created_at: daysAgo(14),
      },
      {
        id: uuid(), patient_id: juniper, provider_id: drAvery, template_type: "soap", status: "draft",
        sections: soap(
          "Follow-up call: new headache",
          "Patient messaged about a new constant headache behind the eyes for two days, worse in the morning, not relieved by ibuprofen.",
          "Telephone encounter; no exam. Last D-dimer elevated at 720 ng/mL.",
          "New neurological symptom in a patient with active cancer and recent DVT. Needs same-week evaluation.",
          "Move up clinic visit, discuss neuroimaging with neurology, advise patient to stop ibuprofen while on enoxaparin.",
        ),
        version: 1, source_system: "internal", created_at: daysAgo(1),
      },
      {
        id: uuid(), patient_id: thistle, provider_id: drAvery, template_type: "consult", status: "signed",
        sections: soap(
          "Oncology consult after pulmonary embolism",
          "Stage IV lung adenocarcinoma on pemetrexed, diagnosed with a pulmonary embolism a month ago; breathing is steady on apixaban.",
          "Oxygen saturation 94% at rest. Lungs clear.",
          "Cancer-associated pulmonary embolism, stable on apixaban.",
          "Continue apixaban and pemetrexed. Reassess in three weeks.",
        ),
        version: 1, signed_at: daysAgo(10), signed_by: drAvery, source_system: "internal", created_at: daysAgo(10),
      },
      {
        id: uuid(), patient_id: basil, provider_id: drAvery, template_type: "progress", status: "signed",
        sections: soap(
          "Diabetes and blood pressure review",
          "Checking glucose most mornings. No low readings. Takes metformin and lisinopril as prescribed.",
          "BP 136/84. A1c 7.4%.",
          "Type 2 diabetes slightly above goal; hypertension near goal.",
          "Continue current medications. Dietitian referral. Recheck A1c in three months.",
        ),
        version: 1, signed_at: daysAgo(21), signed_by: drAvery, source_system: "internal", created_at: daysAgo(21),
      },
    ]);

    // ─── Provider schedules (every day so the schedule page is never empty) ──
    const sched = [drAvery, drQuinn].flatMap((provider) =>
      [0, 1, 2, 3, 4, 5, 6].map((day) => ({
        id: uuid(), provider_id: provider, day_of_week: day, start_time: "13:00", end_time: "21:00",
        slot_duration_minutes: 30, location: "Meadowlark Demo Clinic", is_active: "true", created_at: daysAgo(120),
      })),
    );
    await db.insert(schema.providerSchedules).values(sched);

    // ─── Appointments ──────────────────────────────────────────────
    const appt = (patient: string, provider: string, type: string, start: string, status: string, reason: string, location = "Meadowlark Demo Clinic") => {
      const end = new Date(new Date(start).getTime() + 30 * 60_000).toISOString();
      return { id: uuid(), patient_id: patient, provider_id: provider, appointment_type: type, start_time: start, end_time: end, status, location, reason, created_at: daysAgo(14), updated_at: daysAgo(14) };
    };
    await db.insert(schema.appointments).values([
      appt(juniper, drAvery, "follow_up", atLocal(-12, 10), "completed", "Chemotherapy follow-up"),
      appt(juniper, drAvery, "follow_up", atLocal(0, 10), "confirmed", "Evaluate new headache"),
      appt(juniper, drQuinn, "new_patient", atLocal(3, 9), "scheduled", "Neurology consult for new headache"),
      appt(juniper, drAvery, "follow_up", atLocal(21, 11), "scheduled", "Cycle 4 check-in"),
      appt(thistle, drAvery, "follow_up", atLocal(0, 9), "confirmed", "Pemetrexed cycle review"),
      appt(thistle, drQuinn, "telehealth", atLocal(5, 13), "scheduled", "Telehealth neurology baseline", "Video visit"),
      appt(basil, drAvery, "follow_up", atLocal(1, 14), "scheduled", "Blood pressure recheck"),
      appt(wren, drAvery, "follow_up", atLocal(0, 15), "scheduled", "Asthma control check"),
      appt(wren, drAvery, "follow_up", atLocal(7, 11), "scheduled", "Inhaler technique review"),
    ]);

    // ─── Messages ──────────────────────────────────────────────────
    const conversation = async (patient: string, patientUserId: string | null, provider: string, subject: string, ago: number, bodies: Array<{ from: "patient" | "provider"; text: string; minutesAfter: number }>) => {
      const id = uuid();
      const start = Date.now() - ago * DAY;
      await db.insert(schema.conversations).values({
        id, patient_id: patient, subject, status: "open", created_by: patientUserId ?? provider,
        created_at: new Date(start).toISOString(), updated_at: new Date(start + 60 * 60_000).toISOString(),
      });
      if (patientUserId) {
        await db.insert(schema.conversationParticipants).values({ id: uuid(), conversation_id: id, user_id: patientUserId, role: "patient", joined_at: new Date(start).toISOString() });
      }
      await db.insert(schema.conversationParticipants).values({ id: uuid(), conversation_id: id, user_id: provider, role: "provider", joined_at: new Date(start).toISOString() });
      await db.insert(schema.messages).values(
        bodies.map((b) => ({
          id: uuid(), conversation_id: id,
          sender_id: b.from === "patient" ? (patientUserId ?? provider) : provider,
          body: b.text, message_type: "text",
          read_by: b.from === "provider" ? [provider] : [],
          created_at: new Date(start + b.minutesAfter * 60_000).toISOString(),
        })),
      );
    };
    await conversation(juniper, juniperUser, drAvery, "New headache", 2, [
      { from: "patient", text: "Hello Dr. Placeholder, I have had a headache behind my eyes for two days. It is worse in the morning and ibuprofen has not helped. Should I be worried?", minutesAfter: 0 },
      { from: "provider", text: "Thank you for telling us right away. Please do not take more ibuprofen while you are on enoxaparin. We are moving your visit to today and asking neurology to see you this week. If the headache suddenly worsens or you notice vision changes, weakness or confusion, call 911.", minutesAfter: 95 },
    ]);
    await conversation(juniper, juniperUser, drAvery, "Lab results question", 11, [
      { from: "patient", text: "My blood count result says low. Is that expected with the chemotherapy?", minutesAfter: 0 },
      { from: "provider", text: "A mild dip in white cells and hemoglobin is expected on capecitabine. Your numbers are within the range we plan for. We will recheck in two weeks.", minutesAfter: 180 },
    ]);

    // ─── Provider schedule fixtures complete ───────────────────────
    console.log("");
    console.log("Synthetic demo data seeded.");
    console.log(`  Patients:   Juniper Sample (DEMO-0001, cancer + DVT, open ONCO-VTE-NEURO-001 flag)`);
    console.log(`              Thistle Exemplar (DEMO-0002, cancer + PE, no flag: live headache demo)`);
    console.log(`              Basil Mockingbird (DEMO-0003), Wren Fabricated (DEMO-0004)`);
    console.log(`  Clinicians: avery.placeholder@${DEMO_EMAIL_DOMAIN} (physician, oncology)`);
    console.log(`              quinn.specimen@${DEMO_EMAIL_DOMAIN} (specialist, neurology)`);
    console.log(`              nora.fictional@${DEMO_EMAIL_DOMAIN} (nurse)`);
    console.log(`  Patient:    juniper.sample@${DEMO_EMAIL_DOMAIN}`);
    console.log(`DEMO_PASSWORD=${password}`);
  } finally {
    await client.end();
  }
}

seed().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
