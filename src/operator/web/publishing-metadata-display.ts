export type SyntheticMediaDecision="not_applicable"|"disclose"|"review_required";

export function formatSyntheticMediaDecision(value:unknown):string{
  if(value==="disclose")return "Yes — disclosure required";
  if(value==="not_applicable")return "No — not applicable";
  if(value==="review_required")return "Undecided — review required";
  return "Unknown — delivery preparation blocked";
}

export function formatMadeForKidsDecision(value:unknown):string{
  if(value===true)return "Yes — made for kids";
  if(value===false)return "No — not made for kids";
  return "Undecided — delivery preparation blocked";
}
