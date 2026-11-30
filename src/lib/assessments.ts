import { addDoc, collection, doc, getDoc, serverTimestamp, updateDoc } from "firebase/firestore";
import type { Firestore } from "firebase/firestore";

// Bump together with assessmentFields() in firestore.rules whenever the doc shape changes.
export const ASSESSMENT_SCHEMA_VERSION = 1;
const MAX_CANDIDATE_NAME = 200; // matches firestore.rules
const MAX_NARRATIVE = 20000; // matches firestore.rules

export type NewAssessment = {
  candidateName: string;
  assetId: string;
  assetName: string;
  context: Record<string, string>;
  versions: Record<string, string>;
  // runScoring() output: { result, vdp }
  output: { result: { ffi: number; band: string; validity: { status: string } } } & Record<string, unknown>;
};

// Firestore rejects undefined values; a JSON round-trip drops them and turns NaN/Infinity into null,
// matching how reports were stored before (as a JSON.stringify'd string).
function toFirestoreData<V>(value: V): V {
  return JSON.parse(JSON.stringify(value));
}

/** Saves a scored assessment under users/{uid}/assessments and returns the new doc id. */
export async function createAssessment(db: Firestore, uid: string, a: NewAssessment): Promise<string> {
  const ref = await addDoc(collection(db, "users", uid, "assessments"), {
    ownerUid: uid,
    candidateName: (a.candidateName.trim() || "Anonymous Candidate").slice(0, MAX_CANDIDATE_NAME),
    assetId: a.assetId,
    assetName: a.assetName || "Unknown Asset",
    ffiScore: a.output.result.ffi,
    band: a.output.result.band,
    validityStatus: a.output.result.validity.status,
    versions: toFirestoreData(a.versions),
    context: toFirestoreData(a.context),
    report: toFirestoreData(a.output),
    narrative: null,
    schemaVersion: ASSESSMENT_SCHEMA_VERSION,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return ref.id;
}

/** Attaches the generated narrative to a saved assessment (the only update the rules allow). */
export async function saveNarrative(db: Firestore, uid: string, assessmentId: string, narrative: string): Promise<void> {
  await updateDoc(doc(db, "users", uid, "assessments", assessmentId), {
    narrative: narrative.slice(0, MAX_NARRATIVE),
    updatedAt: serverTimestamp(),
  });
}

export type SavedAssessment = {
  id: string;
  candidateName: string;
  assetId: string;
  assetName: string;
  context: Record<string, string>;
  report: NewAssessment["output"];
  narrative: string | null;
};

/** Reads back one of the user's saved assessments (e.g. after returning from Stripe Checkout); null if missing. */
export async function loadAssessment(db: Firestore, uid: string, assessmentId: string): Promise<SavedAssessment | null> {
  const snap = await getDoc(doc(db, "users", uid, "assessments", assessmentId));
  if (!snap.exists()) return null;
  const d = snap.data();
  return {
    id: snap.id,
    candidateName: d.candidateName ?? "",
    assetId: d.assetId,
    assetName: d.assetName,
    context: d.context ?? {},
    report: d.report,
    narrative: typeof d.narrative === "string" ? d.narrative : null,
  };
}
