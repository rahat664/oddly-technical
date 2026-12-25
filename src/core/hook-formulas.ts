export interface HookFormula { id: string; name: string; description: string; signals: RegExp[]; }
// Reimplemented from the documented upstream concepts; this intentionally
// avoids copying the upstream source/data wholesale.
export const HOOK_FORMULAS: readonly HookFormula[] = [
  { id:"open-question", name:"Open Question", description:"Ask a specific question whose answer is deferred.", signals:[/\?$/u,/\b(?:why|how|what if|which)\b/iu] },
  { id:"contrarian-flip", name:"Contrarian Flip", description:"Challenge an expected assumption.", signals:[/\b(?:but|actually|not|wrong)\b/iu,/\b(?:think|assume|expect)\b/iu] },
  { id:"mistake", name:"The Mistake", description:"Name a likely mistake and its consequence.", signals:[/\b(?:mistake|wrong|stop|never)\b/iu,/\b(?:you|your)\b/iu] },
  { id:"statistic", name:"The Statistic", description:"Use a specific validated number and consequence.", signals:[/\b\d+(?:\.\d+)?\s?%/u,/\b\d+\s+(?:out of|in)\s+\d+\b/iu] },
  { id:"visual-scenario", name:"Visual Scenario", description:"Invite the viewer into a concrete situation.", signals:[/\bimagine\b/iu,/\b(?:see|look|watch)\b/iu] },
  { id:"before-after", name:"Before and After", description:"Contrast two explicit states without inventing results.", signals:[/\b(?:before|after)\b/iu,/\b(?:changed|different|from)\b/iu] },
  { id:"direct-fact", name:"Direct Fact", description:"Lead with a concrete supported fact.", signals:[/\b\d/iu,/\b(?:is|are|has|have)\b/iu] },
  { id:"curiosity-gap", name:"Curiosity Gap", description:"Expose an unresolved reason or exception.", signals:[/\b(?:reason|except|until|almost)\b/iu,/\b(?:why|how|what)\b/iu] },
] as const;
export function classifyHookFormula(text: string): { formula: HookFormula | null; matches: number } { let best: HookFormula|null=null,matches=0; for(const formula of HOOK_FORMULAS){const count=formula.signals.filter(signal=>signal.test(text)).length;if(count>matches){best=formula;matches=count;}} return {formula:best,matches}; }
