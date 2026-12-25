import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";

const MAX_GGUF_STRING_BYTES = 16 * 1024 * 1024;
const MAX_GGUF_METADATA_ENTRIES = 1_000_000;
const MAX_GGUF_TENSORS = 1_000_000;

// Explicit GGML_TYPE numeric values. IDs 4 and 5 belonged to removed Q4_2/Q4_3
// formats and remain unknown here; keeping those holes prevents every later
// tensor type from being silently relabeled by an array/index offset.
const TENSOR_TYPES: Record<number, string> = {
    0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1",
    6: "Q5_0", 7: "Q5_1", 8: "Q8_0", 9: "Q8_1",
    10: "Q2_K", 11: "Q3_K", 12: "Q4_K", 13: "Q5_K", 14: "Q6_K", 15: "Q8_K",
    16: "IQ2_XXS", 17: "IQ2_XS", 18: "IQ3_XXS", 19: "IQ1_S", 20: "IQ4_NL",
    21: "IQ3_S", 22: "IQ2_S", 23: "IQ4_XS", 24: "I8", 25: "I16", 26: "I32",
    27: "I64", 28: "F64", 29: "IQ1_M", 30: "BF16",
    31: "Q4_0_4_4", 32: "Q4_0_4_8", 33: "Q4_0_8_8", 34: "TQ1_0", 35: "TQ2_0",
    36: "IQ4_NL_4_4", 37: "IQ4_NL_4_8", 38: "IQ4_NL_8_8", 39: "MXFP4",
    40: "NVFP4", 41: "Q1_0",
};

const CAPTURED_METADATA = new Set([
    "general.architecture",
    "general.name",
    "general.basename",
    "general.size_label",
    "general.file_type",
    "general.quantization_version",
    "general.alignment",
]);

export interface GgufFingerprint {
    format: "GGUF";
    version: number;
    fileSizeBytes: number;
    sha256: string;
    tensorCount: number;
    metadataCount: number;
    metadata: Record<string, string | number | boolean>;
    tensorTypeIds: Record<string, number>;
    tensorTypes: Record<string, number>;
    unknownTensorTypes: Record<string, number>;
    filenameQuantization: string | null;
    metadataFileTypeQuantization: string | null;
    observedTensorQuantizations: string[];
    quantizationConsistent: boolean | null;
}

function hashFile(filePath: string): Promise<string> {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk: Buffer) => hash.update(chunk));
    return once(stream, "end").then(() => hash.digest("hex"));
}

function parseHeader(filePath: string): Omit<GgufFingerprint, "sha256"> {
    const fd = fs.openSync(filePath, "r");
    const size = fs.fstatSync(fd).size;
    let offset = 0;

    const read = (length: number): Buffer => {
        if (!Number.isSafeInteger(length) || length < 0 || offset + length > size) {
            throw new Error("gguf_truncated_or_invalid_header");
        }
        const value = Buffer.allocUnsafe(length);
        let total = 0;
        while (total < length) {
            const count = fs.readSync(fd, value, total, length - total, offset + total);
            if (count === 0) throw new Error("gguf_truncated_or_invalid_header");
            total += count;
        }
        offset += length;
        return value;
    };

    const u8 = (): number => read(1).readUInt8(0);
    const u16 = (): number => read(2).readUInt16LE(0);
    const u32 = (): number => read(4).readUInt32LE(0);
    const i8 = (): number => read(1).readInt8(0);
    const i16 = (): number => read(2).readInt16LE(0);
    const i32 = (): number => read(4).readInt32LE(0);
    const f32 = (): number => read(4).readFloatLE(0);
    const u64 = (): number => {
        const value = read(8).readBigUInt64LE(0);
        if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("gguf_integer_exceeds_safe_range");
        return Number(value);
    };
    const i64 = (): number => {
        const value = read(8).readBigInt64LE(0);
        if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
            throw new Error("gguf_integer_exceeds_safe_range");
        }
        return Number(value);
    };
    const string = (capture: boolean): string | null => {
        const length = u64();
        if (length > MAX_GGUF_STRING_BYTES || offset + length > size) throw new Error("gguf_string_out_of_bounds");
        if (!capture) {
            offset += length;
            return null;
        }
        return read(length).toString("utf8");
    };
    const skipValue = (type: number): void => {
        const widths: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
        if (type === 8) { string(false); return; }
        if (type === 9) {
            const elementType = u32();
            const count = u64();
            if (count > MAX_GGUF_METADATA_ENTRIES) throw new Error("gguf_array_too_large");
            for (let index = 0; index < count; index++) skipValue(elementType);
            return;
        }
        const width = widths[type];
        if (width === undefined) throw new Error(`gguf_unsupported_metadata_type_${type}`);
        offset += width;
        if (offset > size) throw new Error("gguf_truncated_or_invalid_header");
    };
    const scalar = (type: number): string | number | boolean => {
        switch (type) {
            case 0: return u8();
            case 1: return i8();
            case 2: return u16();
            case 3: return i16();
            case 4: return u32();
            case 5: return i32();
            case 6: return f32();
            case 7: return u8() !== 0;
            case 8: return string(true)!;
            case 10: return u64();
            case 11: return i64();
            case 12: return read(8).readDoubleLE(0);
            default: throw new Error(`gguf_expected_scalar_metadata_type_${type}`);
        }
    };

    try {
        const magic = read(4).toString("ascii");
        if (magic !== "GGUF") throw new Error("gguf_invalid_magic");
        const version = u32();
        if (version < 2 || version > 3) throw new Error(`gguf_unsupported_version_${version}`);
        const tensorCount = u64();
        const metadataCount = u64();
        if (tensorCount > MAX_GGUF_TENSORS || metadataCount > MAX_GGUF_METADATA_ENTRIES) {
            throw new Error("gguf_header_count_out_of_bounds");
        }

        const metadata: Record<string, string | number | boolean> = {};
        for (let index = 0; index < metadataCount; index++) {
            const key = string(true)!;
            const type = u32();
            if (CAPTURED_METADATA.has(key) || key.endsWith(".context_length")) metadata[key] = scalar(type);
            else skipValue(type);
        }

        const tensorTypes: Record<string, number> = {};
        const tensorTypeIds: Record<string, number> = {};
        const unknownTensorTypes: Record<string, number> = {};
        for (let index = 0; index < tensorCount; index++) {
            string(false); // Tensor name
            const dimensions = u32();
            if (dimensions > 4) throw new Error("gguf_tensor_dimension_count_invalid");
            for (let dimension = 0; dimension < dimensions; dimension++) u64();
            const type = u32();
            u64(); // Tensor data offset
            tensorTypeIds[String(type)] = (tensorTypeIds[String(type)] ?? 0) + 1;
            const name = TENSOR_TYPES[type];
            const bucket = name ? tensorTypes : unknownTensorTypes;
            const label = name ?? `TYPE_${type}`;
            bucket[label] = (bucket[label] ?? 0) + 1;
        }

        const tensorQuantizations = Object.keys(tensorTypes).filter(name => name.startsWith("Q") || name.startsWith("IQ") || name.startsWith("TQ") || name.startsWith("MXFP") || name.startsWith("NVFP"));
        const filenameMatch = /(?:^|[_-])(Q\d(?:_K)?(?:_[SM])?)(?:\.|[_-]|$)/iu.exec(path.basename(filePath));
        const filenameQuantization = filenameMatch?.[1]?.toUpperCase() ?? null;
        const fileType = metadata["general.file_type"];
        const fileTypeNames: Record<number, string> = { 14: "Q4_K_S", 15: "Q4_K_M", 16: "Q5_K_S", 17: "Q5_K_M", 18: "Q6_K" };
        const metadataFileTypeQuantization = typeof fileType === "number" ? fileTypeNames[fileType] ?? null : null;
        const expectedTensorTypes: Record<string, string[]> = {
            Q4_K_M: ["Q4_K", "Q6_K"], Q4_K_S: ["Q4_K"],
            Q5_K_M: ["Q5_K", "Q6_K"], Q5_K_S: ["Q5_K"], Q6_K: ["Q6_K"],
        };
        const expectedForFileType = metadataFileTypeQuantization ? expectedTensorTypes[metadataFileTypeQuantization] : undefined;
        const actualQuantizationSet = new Set(tensorQuantizations);
        const expectedQuantizationSet = expectedForFileType ? new Set(expectedForFileType) : undefined;
        const quantizationConsistent = filenameQuantization && metadataFileTypeQuantization
            ? filenameQuantization === metadataFileTypeQuantization &&
                (expectedQuantizationSet
                    ? Object.keys(unknownTensorTypes).length === 0 &&
                        actualQuantizationSet.size === expectedQuantizationSet.size &&
                        [...expectedQuantizationSet].every(type => actualQuantizationSet.has(type) && (tensorTypes[type] ?? 0) > 0)
                    : tensorQuantizations.length > 0)
            : null;

        return {
            format: "GGUF", version, fileSizeBytes: size, tensorCount, metadataCount,
            metadata, tensorTypeIds, tensorTypes, unknownTensorTypes, filenameQuantization,
            metadataFileTypeQuantization, observedTensorQuantizations: tensorQuantizations,
            quantizationConsistent,
        };
    } finally {
        fs.closeSync(fd);
    }
}

export function inspectGgufMetadata(filePath: string): Omit<GgufFingerprint, "sha256"> {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error("gguf_path_is_not_a_file");
    return parseHeader(filePath);
}

export function assertGgufQuantizationConsistent(fingerprint: Pick<GgufFingerprint, "quantizationConsistent">): void {
    if (fingerprint.quantizationConsistent === false) throw new Error("llm_model_quantization_metadata_mismatch");
}

export async function inspectGguf(filePath: string): Promise<GgufFingerprint> {
    const parsed = inspectGgufMetadata(filePath);
    const sha256 = await hashFile(filePath);
    return { ...parsed, sha256 };
}

export async function sha256File(filePath: string): Promise<string> {
    return hashFile(filePath);
}
