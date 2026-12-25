export interface AssetAcquisitionConfig { safeAreaPx: number; }

export function loadAssetAcquisitionConfig(env: NodeJS.ProcessEnv = process.env): AssetAcquisitionConfig {
    const value = Number(env.ASSET_ACQUISITION_SAFE_AREA_PX ?? "72");
    return { safeAreaPx: Number.isInteger(value) && value >= 0 ? value : 72 };
}
