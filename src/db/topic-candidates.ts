import type Database from "better-sqlite3";

export type TopicCandidateStatus =
    | "pending"
    | "evaluated"
    | "rejected"
    | "shortlisted"
    | "selected";

export type TopicDuplicateKind =
    | "exact"
    | "near"
    | null;

export type TopicDuplicateMethod =
    | "normalization"
    | "lexical"
    | "semantic"
    | null;

export interface TopicCandidateRecord {
    id: string;

    batchId:
        string | null;

    brandId:
        string;

    contentType:
        "short"
        | "long_form";

    sourceKind:
        string;

    sourceRef:
        string | null;

    evaluationJson:
        string | null;

    evaluatedAt:
        string | null;

    selectedAt:
        string | null;

    updatedAt:
        string;

    topic:
        string;


    normalizedTopic:
        string;

    status:
        TopicCandidateStatus;

    score:
        number | null;

    approved:
        boolean | null;

    confidence:
        number | null;

    duplicateKind:
        TopicDuplicateKind;

    duplicateMethod:
        TopicDuplicateMethod;

    duplicateCandidateId:
        string | null;

    duplicateSimilarity:
        number | null;

    historyPenalty:
        number;

    jobId:
        string | null;

    createdAt:
        string;
}

export interface InsertTopicCandidateInput {
    id: string;

    batchId?:
        string | null;

    brandId:
        string;

    contentType:
        "short"
        | "long_form";

    sourceKind:
        string;

    sourceRef?:
        string | null;

    topic:
        string;

    normalizedTopic:
        string;

    status:
        TopicCandidateStatus;

    duplicateKind:
        TopicDuplicateKind;

    duplicateMethod:
        TopicDuplicateMethod;

    duplicateCandidateId?:
        string | null;

    duplicateSimilarity?:
        number | null;

    historyPenalty:
        number;
}

export interface HistoricalCandidateTopic {
    id: string;

    batchId:
        string | null;

    topic:
        string;

    normalizedTopic:
        string;
}

export interface HistoricalJobTopic {
    id: string;
    topic: string;
}

function mapCandidateRow(
    row: {
        id: string;

        batch_id:
            string | null;

        brand_id:
            string;

        content_type:
            "short"
            | "long_form";

        source_kind:
            string;

        source_ref:
            string | null;

        topic:
            string;



        normalized_topic:
            string;

        evaluation_json:
            string | null;

        evaluated_at:
            string | null;

        selected_at:
            string | null;

        updated_at:
            string;

        status:
            TopicCandidateStatus;

        score:
            number | null;

        approved:
            number | null;

        confidence:
            number | null;

        duplicate_kind:
            TopicDuplicateKind;

        duplicate_method:
            TopicDuplicateMethod;

        duplicate_candidate_id:
            string | null;

        duplicate_similarity:
            number | null;

        history_penalty:
            number;

        job_id:
            string | null;

        created_at:
            string;
    },
): TopicCandidateRecord {
    return {

        id:
        row.id,

        batchId:
        row.batch_id,

        brandId:
        row.brand_id,

        contentType:
        row.content_type,

        evaluationJson:
        row.evaluation_json,

        evaluatedAt:
        row.evaluated_at,

        selectedAt:
        row.selected_at,

        updatedAt:
        row.updated_at,

        sourceKind:
        row.source_kind,

        sourceRef:
        row.source_ref,

        topic:
        row.topic,

        normalizedTopic:
        row.normalized_topic,

        status:
        row.status,

        score:
        row.score,

        approved:
            row.approved ===
            null
                ? null
                : row.approved ===
                1,

        confidence:
        row.confidence,

        duplicateKind:
        row.duplicate_kind,

        duplicateMethod:
        row.duplicate_method,

        duplicateCandidateId:
        row.duplicate_candidate_id,

        duplicateSimilarity:
        row
            .duplicate_similarity,

        historyPenalty:
        row.history_penalty,

        jobId:
        row.job_id,

        createdAt:
        row.created_at,
    };
}

export function insertTopicCandidate(
    db: Database.Database,
    input:
    InsertTopicCandidateInput,
): TopicCandidateRecord {
    db.prepare(`
        INSERT INTO topic_candidates (
            id,
            batch_id,
            brand_id,
            content_type,
            source_kind,
            source_ref,
            topic,
            normalized_topic,
            status,
            duplicate_kind,
            duplicate_method,
            duplicate_candidate_id,
            duplicate_similarity,
            history_penalty
        )
        VALUES (
            @id,
            @batchId,
            @brandId,
            @contentType,
            @sourceKind,
            @sourceRef,
            @topic,
            @normalizedTopic,
            @status,
            @duplicateKind,
            @duplicateMethod,
            @duplicateCandidateId,
            @duplicateSimilarity,
            @historyPenalty
        )
    `).run({
        id:
        input.id,

        batchId:
            input.batchId ??
            null,

        brandId:
        input.brandId,

        contentType:
        input.contentType,

        sourceKind:
        input.sourceKind,

        sourceRef:
            input.sourceRef ??
            null,

        topic:
        input.topic,

        normalizedTopic:
        input.normalizedTopic,

        status:
        input.status,

        duplicateKind:
        input.duplicateKind,

        duplicateMethod:
        input.duplicateMethod,

        duplicateCandidateId:
            input
                .duplicateCandidateId ??
            null,

        duplicateSimilarity:
            input
                .duplicateSimilarity ??
            null,

        historyPenalty:
        input.historyPenalty,
    });

    const candidate =
        getTopicCandidateById(
            db,
            input.id,
        );

    if (!candidate) {
        throw new Error(
            `Created topic candidate could not be read back: ${input.id}`,
        );
    }

    return candidate;
}

export function getTopicCandidateById(
    db: Database.Database,
    id: string,
): TopicCandidateRecord | undefined {
    const row =
        db.prepare(`
            SELECT *
            FROM topic_candidates
            WHERE id = ?
        `).get(
            id,
        ) as
            | Parameters<
            typeof mapCandidateRow
        >[0]
            | undefined;

    return row
        ? mapCandidateRow(
            row,
        )
        : undefined;
}

export function listRecentCandidateTopics(
    db: Database.Database,
    input: {
        brandId:
            string;

        contentType:
            "short"
            | "long_form";

        // Explicit run scope includes audit-only attempts, regardless of status.
        currentBatchId?: string | null;
        beforeCandidateId?: string;

        recentWindowDays:
            number;
    },
): HistoricalCandidateTopic[] {
    const window =
        `-${input.recentWindowDays} days`;

    const rows =
        db.prepare(`
            SELECT
                id,
                batch_id,
                topic,
                normalized_topic
            FROM topic_candidates
            WHERE brand_id = @brandId
              AND content_type = @contentType
              AND (
                  (status IN ('shortlisted', 'selected')
                   AND created_at >= datetime('now', @window)
                   AND (@currentBatchId IS NULL OR batch_id IS NULL OR batch_id != @currentBatchId))
                  OR (batch_id = @currentBatchId
                      AND (@beforeCandidateId IS NULL OR rowid <
                          (SELECT rowid FROM topic_candidates WHERE id = @beforeCandidateId)))
              )
            ORDER BY created_at DESC
        `).all({
            brandId:
            input.brandId,

            contentType:
            input.contentType,

            currentBatchId: input.currentBatchId ?? null,
            beforeCandidateId: input.beforeCandidateId ?? null,
            window,
        }) as Array<{
            id: string;
            topic: string;
            batch_id:
                string | null;
            normalized_topic: string;
        }>;

    return rows.map(
        (row) => ({
            id:
            row.id,

            batchId:
            row.batch_id,

            topic:
            row.topic,

            normalizedTopic:
            row
                .normalized_topic,
        }),
    );
}

export function listRecentJobTopics(
    db: Database.Database,
    input: {
        brandId:
            string;

        contentType:
            "short"
            | "long_form";

        recentWindowDays:
            number;
    },
): HistoricalJobTopic[] {
    const window =
        `-${input.recentWindowDays} days`;

    return db.prepare(`
        SELECT
            id,
            topic
        FROM jobs
        WHERE brand_id = @brandId
          AND content_type = @contentType
          AND created_at >=
              datetime(
                  'now',
                  @window
              )
        ORDER BY created_at DESC
    `).all({
        brandId:
        input.brandId,

        contentType:
        input.contentType,

        window,
    }) as HistoricalJobTopic[];
}

export interface CompleteTopicCandidateEvaluationInput {
    candidateId:
        string;

    status:
        "evaluated"
        | "rejected";

    evaluationJson:
        string;

    score:
        number;

    approved:
        boolean;

    confidence:
        number;
}

export function completeTopicCandidateEvaluation(
    db: Database.Database,
    input:
    CompleteTopicCandidateEvaluationInput,
): TopicCandidateRecord {
    const result =
        db.prepare(`
            UPDATE topic_candidates
            SET
                status = @status,
                evaluation_json = @evaluationJson,
                score = @score,
                approved = @approved,
                confidence = @confidence,
                evaluated_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = @candidateId
              AND status = 'pending'
              AND evaluation_json IS NULL
        `).run({
            candidateId:
            input.candidateId,

            status:
            input.status,

            evaluationJson:
            input.evaluationJson,

            score:
            input.score,

            approved:
                input.approved
                    ? 1
                    : 0,

            confidence:
            input.confidence,
        });

    if (
        result.changes !== 1
    ) {
        throw new Error(
            `Topic candidate could not be evaluated because it is missing, already evaluated, or no longer pending: ${input.candidateId}`,
        );
    }

    const candidate =
        getTopicCandidateById(
            db,
            input.candidateId,
        );

    if (!candidate) {
        throw new Error(
            `Evaluated topic candidate could not be read back: ${input.candidateId}`,
        );
    }

    return candidate;
}

export function listTopicCandidatesByBatch(
    db: Database.Database,
    batchId: string,
): TopicCandidateRecord[] {
    const rows =
        db.prepare(`
            SELECT *
            FROM topic_candidates
            WHERE batch_id = ?
            ORDER BY
                created_at ASC,
                id ASC
        `).all(
            batchId,
        ) as Array<
            Parameters<
                typeof mapCandidateRow
            >[0]
        >;

    return rows.map(
        mapCandidateRow,
    );
}

export function applyTopicCandidateShortlist(
    db: Database.Database,
    batchId: string,
    candidateIds: string[],
): TopicCandidateRecord[] {
    const selectedIds =
        new Set(
            candidateIds,
        );

    const transaction =
        db.transaction(
            (): TopicCandidateRecord[] => {
                const candidates =
                    listTopicCandidatesByBatch(
                        db,
                        batchId,
                    );

                if (
                    candidates.length ===
                    0
                ) {
                    throw new Error(
                        `Topic candidate batch not found or empty: ${batchId}`,
                    );
                }

                if (
                    candidates.some(
                        (candidate) =>
                            candidate.status ===
                            "selected",
                    )
                ) {
                    throw new Error(
                        "Cannot rerank a batch after a candidate has been selected",
                    );
                }

                for (
                    const candidateId of
                    selectedIds
                    ) {
                    const candidate =
                        candidates.find(
                            (item) =>
                                item.id ===
                                candidateId,
                        );

                    if (!candidate) {
                        throw new Error(
                            `Shortlist candidate does not belong to batch: ${candidateId}`,
                        );
                    }

                    if (
                        candidate.status !==
                        "evaluated" &&
                        candidate.status !==
                        "shortlisted"
                    ) {
                        throw new Error(
                            `Candidate cannot be shortlisted from status ${candidate.status}: ${candidate.id}`,
                        );
                    }
                }

                for (
                    const candidate of
                    candidates
                    ) {
                    if (
                        selectedIds.has(
                            candidate.id,
                        )
                    ) {
                        if (
                            candidate.status !==
                            "shortlisted"
                        ) {
                            db.prepare(`
                                UPDATE topic_candidates
                                SET
                                    status = 'shortlisted',
                                    updated_at = CURRENT_TIMESTAMP
                                WHERE id = ?
                                  AND status = 'evaluated'
                            `).run(
                                candidate.id,
                            );
                        }

                        continue;
                    }

                    /*
                     * Allows deterministic reranking
                     * before human selection.
                     */
                    if (
                        candidate.status ===
                        "shortlisted"
                    ) {
                        db.prepare(`
                            UPDATE topic_candidates
                            SET
                                status = 'evaluated',
                                updated_at = CURRENT_TIMESTAMP
                            WHERE id = ?
                              AND status = 'shortlisted'
                        `).run(
                            candidate.id,
                        );
                    }
                }

                return listTopicCandidatesByBatch(
                    db,
                    batchId,
                );
            },
        );

    return transaction();
}

export interface ApplySemanticTopicHistoryInput {
    candidateId:
        string;

    duplicateCandidateId:
        string;

    semanticConfidence:
        number;

    historyPenalty:
        number;
}

export function applySemanticTopicHistoryMatch(
    db: Database.Database,
    input:
    ApplySemanticTopicHistoryInput,
): TopicCandidateRecord {
    const semanticSimilarity =
        Math.max(
            0,
            Math.min(
                1,
                input.semanticConfidence /
                100,
            ),
        );

    const result =
        db.prepare(`
            UPDATE topic_candidates
            SET
                duplicate_kind = 'near',
                duplicate_method = 'semantic',
                duplicate_candidate_id =
                    @duplicateCandidateId,
                duplicate_similarity =
                    @semanticSimilarity,
                history_penalty =
                    @historyPenalty,
                updated_at =
                    CURRENT_TIMESTAMP
            WHERE id = @candidateId
              AND status = 'pending'
              AND duplicate_kind IS NULL
              AND duplicate_method IS NULL
        `).run({
            candidateId:
            input.candidateId,

            duplicateCandidateId:
            input.duplicateCandidateId,

            semanticSimilarity,

            historyPenalty:
            input.historyPenalty,
        });

    if (
        result.changes !==
        1
    ) {
        throw new Error(
            `Semantic history match could not be applied to candidate: ${input.candidateId}`,
        );
    }

    const candidate =
        getTopicCandidateById(
            db,
            input.candidateId,
        );

    if (!candidate) {
        throw new Error(
            `Topic candidate missing after semantic history update: ${input.candidateId}`,
        );
    }

    return candidate;
}