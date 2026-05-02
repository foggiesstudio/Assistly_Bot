import OpenAI from "openai";

type Intent = "price" | "objection" | "unsure" | "interest";
type ImproveMode = "sell" | "objection" | "soften" | "rewrite";

const MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";
const client = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  : null;
const BASE_SYSTEM_PROMPT = `You are a professional sales assistant.
Your goal is to help close deals in chat conversations.
Write short, natural, human-like replies.
Avoid generic AI phrases.
Be confident but not aggressive.
Focus on clarity and persuasion.`;
const FEW_SHOT_EXAMPLES = [
  'Input: "дорого"',
  'Output: "Понимаю, цена может казаться высокой. Давайте покажу, за счет чего это окупается."',
  "",
  'Input: "я подумаю"',
  'Output: "Конечно. Скажите, что именно вызывает сомнения? Помогу разобраться."',
].join("\n");

const INTENTS: Intent[] = ["price", "objection", "unsure", "interest"];

function normalizeIntent(value: string): Intent {
  const clean = String(value || "").trim().toLowerCase();
  return INTENTS.includes(clean as Intent) ? (clean as Intent) : "interest";
}

function fallbackIntent(message: string): Intent {
  const text = String(message || "").toLowerCase();

  if (/(сколько|цена|стоимость|прайс|цено|бюджет|дорого)/i.test(text)) return "price";
  if (/(дорого|не подходит|не интересно|уже работаем|подумаю|не сейчас|не нужно|сомневаюсь)/i.test(text)) return "objection";
  if (/(не уверен|не уверена|не знаю|возможно|может быть|надо подумать|пока не понял|пока не понимаю)/i.test(text)) return "unsure";
  return "interest";
}

async function callOpenAI(system: string, prompt: string, maxTokens = 120, temperature = 0.3) {
  if (!client) return "";

  try {
    const res = await client.chat.completions.create({
      model: MODEL,
      temperature,
      max_tokens: maxTokens,
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
    });

    return res.choices[0]?.message?.content?.trim() || "";
  } catch (error) {
    console.error("aiSales OpenAI error:", error instanceof Error ? error.message : error);
    return "";
  }
}

export async function detectIntent(message: string): Promise<Intent> {
  const fallback = fallbackIntent(message);
  const result = await callOpenAI(
    [
      BASE_SYSTEM_PROMPT,
      "Ты классификатор сообщений в продажах.",
      "Определи намерение клиента и верни только одно слово.",
      "Допустимые ответы: price, objection, unsure, interest.",
      "Никаких пояснений и знаков препинания.",
    ].join(" "),
    `Сообщение клиента:\n${message}`,
    8,
    0
  );

  return normalizeIntent(result || fallback);
}

export async function generateSalesReply(message: string, intent: string): Promise<string> {
  const normalizedIntent = normalizeIntent(intent || fallbackIntent(message));
  const result = await callOpenAI(
    [
      BASE_SYSTEM_PROMPT,
      "Пиши короткий, естественный и направленный на продажу ответ клиенту.",
      "Не пиши пояснений, только готовое сообщение для отправки.",
      "Сохраняй уверенный и спокойный тон.",
      "Если уместно, мягко веди к следующему шагу: уточнение, созвон, КП, демонстрация, оплата.",
    ].join(" "),
    [
      `Intent: ${normalizedIntent}`,
      "Примеры ответов:",
      FEW_SHOT_EXAMPLES,
      "",
      "Сценарии:",
      "- price: отвечай на вопрос о цене и подводи к уточнению объема или формата.",
      "- objection: мягко снимай возражение и возвращай к ценности.",
      "- unsure: снижай неопределенность и предлагай простой следующий шаг.",
      "- interest: поддерживай интерес и переводи к действию.",
      "",
      `Сообщение клиента:\n${message}`,
      "",
      "Сгенерируй 1 короткий ответ.",
    ].join("\n"),
    180,
    0.4
  );

  if (result) return result;

  const fallbackReplies: Record<Intent, string> = {
    price: "Спасибо за интерес. Чтобы сориентировать вас по стоимости точно, уточните, пожалуйста, нужный объем или формат.",
    objection: "Понимаю вас. Давайте коротко уточню задачу и предложу вариант, который действительно будет иметь смысл для вас.",
    unsure: "Это нормально. Могу в двух сообщениях показать, как это будет выглядеть именно в вашем случае.",
    interest: "Отлично. Давайте быстро уточним детали, и я предложу вам следующий удобный шаг.",
  };

  return fallbackReplies[normalizedIntent];
}

export async function improveReply(reply: string, mode: string): Promise<string> {
  const normalizedMode: ImproveMode = ["sell", "objection", "soften", "rewrite"].includes(String(mode))
    ? (mode as ImproveMode)
    : "rewrite";

  const modeInstruction: Record<ImproveMode, string> = {
    sell: "Сделай ответ более продающим, но без давления.",
    objection: "Сделай ответ сильнее для обработки возражения.",
    soften: "Сделай ответ мягче и деликатнее, сохранив смысл.",
    rewrite: "Перепиши ответ естественнее и чище.",
  };

  const result = await callOpenAI(
    [
      BASE_SYSTEM_PROMPT,
      "Переписываешь ответы менеджера по продажам.",
      "Верни только финальную версию ответа, без комментариев.",
      "Ответ должен быть коротким и естественным.",
    ].join(" "),
    [
      `Mode: ${normalizedMode}`,
      "Примеры ответов:",
      FEW_SHOT_EXAMPLES,
      "",
      modeInstruction[normalizedMode],
      "",
      `Исходный ответ:\n${reply}`,
    ].join("\n"),
    180,
    0.35
  );

  return result || reply;
}
