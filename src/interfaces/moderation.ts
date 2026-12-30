

const moderationCategories : ModerationCategory[] = [
    { code: '0', description: 'SAFE' },
    { code: '1', description: 'QUESTIONABLE' },
    { code: '2', description: 'UNSAFE' }
];

const emptyModerationCategory: ModerationCategory = {
    code: '99',
    description: 'Unknown'
};

interface ModerationCategory {
    code: string;
    description: string;
    // What an AI model said of it, in one sentence.
    why?: string;
}

interface AiModel {
    use: "people" | "files";
    endpoint: string;
    name: string;
    apikey: string;
    guide: string;
    dailyLimit: number;
    // The answer for a picture with orders written in it.
    orders?: string;
}

interface ModelAnswer {
    // "" when there is none, and why in `problem`.
    answer: string;
    why: string;
    problem: string;
}

interface ModerationJob {
    originTable: string;    
    originId: string;
    tenant: string;
}

export { moderationCategories, ModerationCategory, emptyModerationCategory, ModerationJob, AiModel, ModelAnswer };