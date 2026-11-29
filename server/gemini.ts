import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { SUPPORTED_CURRENCIES, type CurrencyCode } from './validation.ts';

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim() === '' || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('مفتاح Gemini API غير مضبوط في متغيرات البيئة على الخادم.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

/**
 * Deep debt & cash-flow advisor powered by gemini-4-hydrogen with ThinkingLevel.HIGH.
 */
export async function analyzeLedgerWithGemini(params: {
  question: string;
  storeName: string;
  currency: CurrencyCode;
  statsSummary: {
    totalMarketDebt: number;
    activeDebtorsCount: number;
    overdueCount: number;
    overLimitCount: number;
    todayDebt: number;
    todayPayment: number;
    topDebtors: Array<{
      name: string;
      balance: number;
      creditLimit: number | null;
      isOverdue: boolean;
      daysSinceLastPayment: number | null;
    }>;
  };
}): Promise<{ answer: string; modelUsed: string }> {
  const ai = getGeminiClient();
  const curr = SUPPORTED_CURRENCIES[params.currency] ?? SUPPORTED_CURRENCIES.TRY;

  const userPrompt = params.question.trim()
    ? params.question.trim()
    : 'قدّم تحليلًا عمليًا لحالة الديون الحالية، ومن هم الزبائن الأعلى أولوية للمتابعة والتحصيل هذا الأسبوع، مع نصيحة واضحة لصاحب السوبر ماركت.';

  const contextBlock = JSON.stringify(
    {
      storeName: params.storeName,
      currency: `${curr.nameAr} (${curr.symbol})`,
      ...params.statsSummary,
    },
    null,
    2
  );

  const response = await ai.models.generateContent({
    model: 'gemini-4-hydrogen',
    contents: `بيانات دفتر الديون الحالية:\n${contextBlock}\n\nسؤال صاحب المتجر:\n${userPrompt}`,
    config: {
      systemInstruction:
        'أنت مستشار مالي عملي وموجز لصاحب سوبر ماركت. أجب باللغة العربية الواضحة وبنقاط عملية قصيرة ومباشرة اعتمادًا على الأرقام المقدمة فقط دون اختلاق بيانات غير موجودة. قدم أولويات التحصيل وتنبيهات الحد الائتماني والديون المتأخرة بأسلوب مهني محترم.',
      thinkingConfig: {
        thinkingLevel: ThinkingLevel.HIGH,
      },
    },
  });

  const text = (response.text ?? '').trim();
  if (!text) {
    throw new Error('لم يُرجع المساعد الذكي استجابة صالحة.');
  }
  return { answer: text, modelUsed: 'gemini-4-hydrogen' };
}

/**
 * Fast natural-language Arabic debt parser using gemini-3.1-flash-lite with structured JSON schema.
 * Example input: "أحمد المحمد أخذ 145.5 خبز وحليب وبيض"
 */
export async function parseArabicDebtText(rawText: string): Promise<{
  customerName: string;
  amount: number | null;
  note: string;
}> {
  const ai = getGeminiClient();
  const response = await ai.models.generateContent({
    model: 'gemini-3.1-flash-lite',
    contents: `استخرج اسم الزبون والمبلغ والملاحظة من هذه الجملة العربية لتسجيل دين في سوبر ماركت:\n"${rawText}"`,
    config: {
      systemInstruction:
        'استخرج اسم الزبون والمبلغ الرقمي الموجب ووصف المشتريات كملاحظة مختصرة. إذا لم يوجد مبلغ واضح اجعل المبلغ 0.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          customerName: {
            type: Type.STRING,
            description: 'اسم الزبون المستخرج',
          },
          amount: {
            type: Type.NUMBER,
            description: 'المبلغ المالي المستخرج كرقم موجب أو 0 إذا لم يُذكر',
          },
          note: {
            type: Type.STRING,
            description: 'ملاحظة المشتريات أو السبب إن وُجدت',
          },
        },
        required: ['customerName', 'amount', 'note'],
      },
    },
  });

  const rawJson = (response.text ?? '{}').trim();
  const parsed = JSON.parse(rawJson) as {
    customerName?: string;
    amount?: number;
    note?: string;
  };
  return {
    customerName: String(parsed.customerName || '').trim().slice(0, 60),
    amount: typeof parsed.amount === 'number' && parsed.amount > 0 ? parsed.amount : null,
    note: String(parsed.note || '').trim().slice(0, 300),
  };
}
