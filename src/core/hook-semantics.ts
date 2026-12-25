export type HookSemanticClass =
    | "open_question"
    | "open_hypothetical"
    | "factual_assertion"
    | "factual_presupposition"
    | "ambiguous";

const questionEnd = /\?\s*$/u;
const answerFreeStart = /^(?:what happens|what would happen|what if|would|could|can|if|suppose|imagine|is it possible)\b/i;

/** Detects an outcome embedded in a question, including modal-looking framing. */
export function embeddedOutcome(text: string): boolean {
    return /\b(?:but|yet|and)\s+(?:(?:it|that|the\w*|they)\s+)?(?:still\s+)?(?:(?:manage\w*)\s+to\s+)?(?:work\w*|read\w*|scan\w*|decod\w*|function\w*|surviv\w*|recover\w*|restor\w*|remain\w*\s+readable)\b/i.test(text)
        || /\b(?:when|while|once)\s+(?:(?:it|they|the\w+)\s+)?(?:is\s+|was\s+)?(?:scann?\w*|read\w*|decod\w*)\b[\s\S]{0,100}\b(?:still|correct(?:ly)?|successfully|properly)\b/i.test(text)
        || /\b(?:why|how)\b[\s\S]*\b(?:still\s+(?:(?:manage\w*)\s+to\s+)?(?:work\w*|read\w*|scan\w*|decod\w*|function\w*|surviv\w*|recover\w*|restor\w*)|manage\w*\s+to\s+(?:work\w*|read\w*|scan\w*|decod\w*|function\w*|surviv\w*|recover\w*|restor\w*))\b/i.test(text)
        || /\b(?:how|why)\b[\s\S]*\b(?:does|can|did|could)\b[\s\S]*\bmanage\w*\s+to\b/i.test(text)
        || /\bonly to find\b[\s\S]*\b(?:still|work|read|scan|decode|function|recover)\b/i.test(text)
        || /\b(?:turns out|when you\b[\s\S]*\bit still|despite\b[\s\S]*\bstill)\b/i.test(text);
}

export function presuppositionalQuestion(text: string): boolean {
    const value = text.trim();
    return questionEnd.test(value)
        && (embeddedOutcome(value)
            || /\b(?:can|could|would|will|might)\b[\s\S]*\boutcome\b/i.test(value)
            || /^(?:why|how)\b[\s\S]*\b(?:use\w*|work\w*|function\w*|scan\w*|read\w*|decod\w*|surviv\w*|recover\w*|restor\w*|manage\w*|help\w*|allow\w*|method|mechanism|designed|built|called|based|similar|outcome)\b/i.test(value));
}

export function classifyHookSemantics(text: string): HookSemanticClass {
    const value = text.trim();
    const question = questionEnd.test(value);
    if (question && presuppositionalQuestion(value)) {
        return "factual_presupposition";
    }
    if (question && answerFreeStart.test(value)) {
        return /^what if|^suppose|^imagine|^if\b/i.test(value)
            ? "open_hypothetical"
            : "open_question";
    }
    if (question && /\b(?:can|could|would|will|might)\s+(?:it|they|this|that|the\w+)\b[\s\S]*\?\s*$/i.test(value) && !embeddedOutcome(value)) {
        return "open_question";
    }
    if (embeddedOutcome(value)) {
        return question ? "factual_presupposition" : "factual_assertion";
    }
    if (!question && /\b(?:can|could|would|will|may|might)\s+(?:still\s+)?(?:work|read|scan|decode|function|recover|restore|survive)\b/i.test(value)) {
        return "factual_assertion";
    }
    if (/\b(?:is|are|has|have|can|uses?|used|works?|functions?|allows?|restores?|corrects?|method|code|data|error|damage|dirty|mathematical|designed|created|intended|built|withstand|ensure|integrity|decode|scan|read|recover|outcome)\b/i.test(value)) {
        return question ? "open_question" : "factual_assertion";
    }
    return question ? "open_question" : "ambiguous";
}

export function assertHookSemanticDisposition(
    semanticClass: HookSemanticClass,
    claimCount: number,
    disposition: "eligible_rhetorical" | "eligible_factual",
): void {
    if (disposition === "eligible_rhetorical" &&
        (claimCount !== 0 || !["open_question", "open_hypothetical"].includes(semanticClass))) {
        throw new Error("INTERNAL_HOOK_CLASSIFICATION_INCONSISTENCY");
    }
    if (disposition === "eligible_factual" && claimCount === 0 &&
        semanticClass === "factual_presupposition") {
        throw new Error("INTERNAL_HOOK_CLASSIFICATION_INCONSISTENCY");
    }
}
