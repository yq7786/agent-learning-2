import { createOpenAI } from "@ai-sdk/openai";
import "dotenv/config";

const deepSeek = createOpenAI({
  baseURL: "https://api.deepseek.com",
  apiKey: process.env.DEEPSEEK_API_KEY,
});

export const MODEL_ID = "deepseek-flash";
export const model = deepSeek.chat(MODEL_ID);

/** Tokens the model accepts per request (prompt + output). */
export const CONTEXT_WINDOW = Number(process.env.CONTEXT_WINDOW ?? 128_000);
