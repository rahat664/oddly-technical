import type Database from "better-sqlite3";
export function dropVerificationTables(db: Database.Database): void {
    for(const table of ["research_targeted_conflicts","research_claim_group_resolutions","research_targeted_evidence","research_targeted_extractions"])db.exec(`DROP TABLE IF EXISTS ${table}`);
    // Empty verification tables only, when constructing historical schema fixtures.
    for (const table of ["research_contradictions", "research_claim_relations", "research_claim_group_sources",
        "research_claim_group_members", "research_claim_group_verifications", "research_claim_classifications",
        "research_source_classifications", "research_claim_groups", "research_verification_runs"]) db.exec(`DROP TABLE ${table}`);
}
