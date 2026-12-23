require('dotenv').config();
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

// حماية عامة ضد الإغراق (Rate Limiting)
app.use('/api/', rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: { error: 'تم تجاوز عدد الطلبات المسموح بها في الدقيقة.' }
}));

// مخزن بسيط في الذاكرة للعرض التجريبي (استبدله بـ PostgreSQL أو Firestore في الإنتاج)
const usageStore = new Map();

function getTodayKey() {
  return new Date().toISOString().slice(0, 10);
}

function checkAndIncrementQuota(userId, type) {
  const day = getTodayKey();
  const key = `${userId}:${day}`;
  const current = usageStore.get(key) || { messages: 0, images: 0 };

  const maxMessages = Number(process.env.FREE_DAILY_MESSAGES || 25);
  const maxImages = Number(process.env.FREE_DAILY_IMAGES || 5);

  if (type === 'image') {
    if (current.images >= maxImages) {
      return { allowed: false, error: 'وصلت إلى الحد اليومي المجاني لتوليد الصور.' };
    }
    current.images += 1;
  } else {
    if (current.messages >= maxMessages) {
      return { allowed: false, error: 'وصلت إلى الحد اليومي المجاني للرسائل.' };
    }
    current.messages += 1;
  }
  usageStore.set(key, current);
  return { allowed: true, usage: current };
}

function getUserId(req) {
  // في الإنتاج: تحقق من JWT أو Firebase ID Token هنا
  const auth = req.headers['authorization'] || '';
  if (!auth.startsWith('Bearer ')) return null;
  return auth.slice(7).trim() || null;
}

// 1) الدردشة والبحث الحي عبر Google Search
app.post('/api/chat', async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ error: 'مطلوب تسجيل الدخول.' });

    const quota = checkAndIncrementQuota(userId, 'chat');
    if (!quota.allowed) return res.status(429).json({ error: quota.error });

    const { messages = [], search = false } = req.body;
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'الرسائل مطلوبة.' });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    const model = process.env.TEXT_MODEL || 'gemini-2.5-flash';

    const payload = {
      contents: messages.map(m => ({
        role: m.role === 'user' ? 'user' : 'model',
        parts: [{ text: String(m.text || '') }]
      })),
      safetySettings: [
        { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_LOW_AND_ABOVE' },
        { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_LOW_AND_ABOVE' }
      ]
    };

    if (search) {
      payload.tools = [{ google_search: {} }];
    }

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }
    );

    const data = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({ error: data.error?.message || 'خطأ من Gemini API' });
    }

    const candidate = data.candidates?.[0];
    const reply = candidate?.content?.parts?.map(p => p.text || '').join('') || '';
    const chunks = candidate?.groundingMetadata?.groundingChunks || [];
    const sources = chunks.filter(c => c.web).map(c => ({ title: c.web.title, uri: c.web.uri }));

    res.json({ reply, sources, usage: quota.usage });
  } catch (err) {
    res.status(500).json({ error: 'خطأ داخلي في الخادم.' });
  }
});

// 2) توليد الصور
app.post('/api/image', async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ error: 'مطلوب تسجيل الدخول.' });

    const quota = checkAndIncrementQuota(userId, 'image');
    if (!quota.allowed) return res.status(429).json({ error: quota.error });

    const { prompt } = req.body;
    if (!prompt || typeof prompt !== 'string') {
      return res.status(400).json({ error: 'وصف الصورة مطلوب.' });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    const model = process.env.IMAGE_MODEL || 'gemini-2.5-flash-image';

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseModalities: ['TEXT', 'IMAGE'] }
        })
      }
    );

    const data = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({ error: data.error?.message || 'خطأ في توليد الصورة' });
    }

    const parts = data.candidates?.[0]?.content?.parts || [];
    let imageBase64 = null;
    let mimeType = 'image/png';
    let text = '';

    for (const p of parts) {
      if (p.inlineData) {
        imageBase64 = p.inlineData.data;
        mimeType = p.inlineData.mimeType || 'image/png';
      } else if (p.text) {
        text += p.text;
      }
    }

    res.json({ text, imageBase64, mimeType, usage: quota.usage });
  } catch (err) {
    res.status(500).json({ error: 'خطأ داخلي في الخادم.' });
  }
});

// 3) نقطة إبلاغ عن محتوى مسيء (مطلوبة للمتاجر)
app.post('/api/report', (req, res) => {
  const { messageId, reason } = req.body || {};
  console.log('REPORT:', { messageId, reason, at: new Date().toISOString() });
  res.json({ ok: true, message: 'تم استلام البلاغ وسيتم مراجعته.' });
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`AI Store Backend running on port ${PORT}`));
