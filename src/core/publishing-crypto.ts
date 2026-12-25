import crypto from "node:crypto";

export type Ciphertext = { version:1; keyId:string; iv:string; tag:string; data:string };
function keyMaterial():{key:Buffer;keyId:string}{
  const raw=process.env.PUBLISHING_TOKEN_ENCRYPTION_KEY;
  if(!raw)throw new Error("publishing_token_encryption_key_missing");
  let key:Buffer;try{key=Buffer.from(raw,"base64");}catch{throw new Error("publishing_token_encryption_key_invalid");}
  if(key.length!==32)throw new Error("publishing_token_encryption_key_must_be_32_bytes_base64");
  return {key,keyId:crypto.createHash("sha256").update(key).digest("hex").slice(0,16)};
}
export function encryptPublishingSecret(value:string):string{
  if(!value)throw new Error("publishing_secret_empty");const {key,keyId}=keyMaterial(),iv=crypto.randomBytes(12),cipher=crypto.createCipheriv("aes-256-gcm",key,iv);cipher.setAAD(Buffer.from(`oddly-technical-publishing-v1:${keyId}`));const data=Buffer.concat([cipher.update(value,"utf8"),cipher.final()]);const out:Ciphertext={version:1,keyId,iv:iv.toString("base64url"),tag:cipher.getAuthTag().toString("base64url"),data:data.toString("base64url")};return JSON.stringify(out);
}
export function decryptPublishingSecret(encoded:string):string{
  let blob:Ciphertext;try{blob=JSON.parse(encoded) as Ciphertext;}catch{throw new Error("publishing_ciphertext_invalid");}const {key,keyId}=keyMaterial();if(blob.version!==1||blob.keyId!==keyId)throw new Error("publishing_encryption_key_mismatch");try{const decipher=crypto.createDecipheriv("aes-256-gcm",key,Buffer.from(blob.iv,"base64url"));decipher.setAAD(Buffer.from(`oddly-technical-publishing-v1:${keyId}`));decipher.setAuthTag(Buffer.from(blob.tag,"base64url"));return Buffer.concat([decipher.update(Buffer.from(blob.data,"base64url")),decipher.final()]).toString("utf8");}catch{throw new Error("publishing_ciphertext_authentication_failed");}
}
