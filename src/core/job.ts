import { z } from "zod";

export const ContentTypeSchema = z.enum([
    "short",
    "long_form",
]);

export const JobStatusSchema = z.enum([
    "created",
    "running",
    "waiting_approval",
    "completed",
    "failed",
    "cancelled",
]);

export const CreateJobInputSchema = z.object({
    brandId: z
        .string()
        .min(1)
        .default("oddly-technical"),

    contentType: ContentTypeSchema,

    topic: z
        .string()
        .trim()
        .min(3)
        .max(500),
});

export type ContentType = z.infer<
    typeof ContentTypeSchema
>;

export type JobStatus = z.infer<
    typeof JobStatusSchema
>;

export type CreateJobInput = z.infer<
    typeof CreateJobInputSchema
>;

export interface JobRecord {
    id: string;
    brand_id: string;
    content_type: ContentType;
    topic: string;
    status: JobStatus;
    current_stage: string | null;
    created_at: string;
    updated_at: string;
}