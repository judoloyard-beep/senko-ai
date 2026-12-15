
export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const GEMINI_KEY = process.env.GEMINI_API_KEY;
  const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const ANON_KEY = process.env.SUPABASE_ANON_KEY || SERVICE_KEY;

  const MAX_IMAGE_LENGTH = 4200000;
  const ALLOWED_IMAGES = [
    "image/jpeg",
    "image/png",
    "image/webp"
  ];

  const dbHeaders = {
    apikey: SERVICE_KEY,
    Authorization: `Bearer ${SERVICE_KEY}`,
    "Content-Type": "application/json"
  };

  // ==================================
  // GEMINI ENGINE
  // ==================================

  async function askGemini({
    message,
    systemPrompt,
    history = [],
    image = null,
    json = false
  }) {
    const contents = history.map(item => ({
      role: item.role,
      parts: [{ text: item.text }]
    }));

    const currentParts = [{
      text: message || "Tolong jelaskan gambar ini."
    }];

    if (image) {
      currentParts.push({
        inlineData: {
          mimeType: image.mimeType,
          data: image.data
        }
      });
    }

    contents.push({
      role: "user",
      parts: currentParts
    });

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": GEMINI_KEY
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemPrompt }]
          },
          contents,
          generationConfig: {
            temperature: json ? 0.2 : 0.55,
            maxOutputTokens: 8192,
            ...(json ? {
              responseMimeType: "application/json"
            } : {})
          }
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error("GEMINI ERROR:", data);

      throw new Error(
        data.error?.message || "Gemini API gagal."
      );
    }

    const candidate = data.candidates?.[0];

    const reply = candidate?.content?.parts
      ?.map(part => part.text || "")
      .join("")
      .trim();

    if (!reply) {
      throw new Error(
        "Jawaban kosong. Status: " +
        (candidate?.finishReason || "unknown")
      );
    }

    return {
      reply,
      finishReason: candidate.finishReason
    };
  }

  // ==================================
  // SUPABASE HELPERS
  // ==================================

  async function supabaseRequest(path, options = {}) {
    const response = await fetch(
      `${SUPABASE_URL}/rest/v1/${path}`,
      {
        ...options,
        headers: {
          ...dbHeaders,
          ...(options.headers || {})
        }
      }
    );

    if (!response.ok) {
      const detail = await response.text();

      console.error("SUPABASE ERROR:", detail);

      throw new Error(
        "Database gagal: " + response.status
      );
    }

    if (response.status === 204) return null;

    return response.json();
  }

  // ==================================
  // VALIDASI REQUEST
  // ==================================

  try {
    if (!GEMINI_KEY || (req.body?.isGuest !== true && (!SUPABASE_URL || !SERVICE_KEY))) {
      throw new Error("Konfigurasi server belum lengkap.");
    }

    const {
      message = "",
      userId,
      image = null,
      history = [],
      isGuest = false
    } = req.body || {};

    if (typeof message !== "string" || message.length > 12000) {
      return res.status(400).json({
        error: "Pesan tidak valid atau terlalu panjang."
      });
    }

    if (
      !message.trim() &&
      !image
    ) {
      return res.status(400).json({
        error: "Pesan atau gambar harus diisi."
      });
    }

    if (
      isGuest !== true &&
      (typeof userId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId))
    ) {
      return res.status(400).json({
        error: "Identitas pengguna tidak valid."
      });
    }

    // ==================================
    // AUTENTIKASI
    // ==================================

    let verifiedUser = null;

    if (isGuest === true) {
      if (image) {
        return res.status(403).json({
          error: "Login diperlukan untuk mengirim gambar."
        });
      }
    } else {
      const authHeader = req.headers.authorization || "";

      if (!authHeader.startsWith("Bearer ")) {
        return res.status(401).json({
          error: "Silakan login kembali."
        });
      }

      const token = authHeader.slice(7);

      const authResponse = await fetch(
        `${SUPABASE_URL}/auth/v1/user`,
        {
          headers: {
            apikey: ANON_KEY,
            Authorization: `Bearer ${token}`
          }
        }
      );

      if (!authResponse.ok) {
        return res.status(401).json({
          error: "Sesi login tidak valid."
        });
      }

      verifiedUser = await authResponse.json();

      if (verifiedUser.id !== userId) {
        return res.status(403).json({
          error: "Identitas akun tidak cocok."
        });
      }
    }

    // ==================================
    // VALIDASI GAMBAR
    // ==================================

    if (image) {
      if (
        typeof image !== "object" ||
        !ALLOWED_IMAGES.includes(image.mimeType) ||
        typeof image.data !== "string"
      ) {
        return res.status(400).json({
          error: "Format gambar tidak valid."
        });
      }

      if (
        image.data.length > MAX_IMAGE_LENGTH ||
        image.data.length === 0 ||
        image.data.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
      ) {
        return res.status(400).json({
          error: "Ukuran atau data gambar tidak valid."
        });
      }
    }

    // ==================================
    // VALIDASI HISTORY
    // ==================================

    if (!Array.isArray(history) || history.length > 12) {
      return res.status(400).json({
        error: "Riwayat percakapan tidak valid."
      });
    }

    const safeHistory = history
      .filter(item =>
        item &&
        ["user", "model"].includes(item.role) &&
        typeof item.text === "string"
      )
      .slice(-12)
      .map(item => ({
        role: item.role,
        text: item.text.slice(0, 5000)
      }));

    // ==================================
    // MEMORI PENGGUNA
    // ==================================

    let memories = [];

    if (verifiedUser) {
      memories = await supabaseRequest(
        `user_memories?select=memory&user_id=eq.${encodeURIComponent(userId)}&order=created_at.desc&limit=8`
      );
    }

    const memoryText = memories.length
      ? memories.map(item =>
          "- " + String(item.memory || "").slice(0, 300)
        ).join("\n").slice(0, 3000)
      : "Belum ada memori.";

    // ==================================
    // SENKO SYSTEM PROMPT
    // ==================================

    const systemPrompt = `
Kamu adalah Senko AI, asisten ai yang ramah dan membantu. Tolak permintaan ilegal atau berbahaya dengan sopan dan tawarkan alternatif yang aman.
Memori pengguna:
${memoryText}
`;

    // ==================================
    // GENERATE ANSWER
    // ==================================

    const result = await askGemini({
      message,
      systemPrompt,
      history: safeHistory,
      image
    });

    const reply = result.reply;

    // ==================================
    // SIMPAN CHAT AKUN
    // ==================================

    if (verifiedUser) {
      try {
        await supabaseRequest("chat_logs", {
          method: "POST",
          headers: {
            Prefer: "return=minimal"
          },
          body: JSON.stringify({
            user_id: userId,
            user_message: message || "[Gambar dikirim]",
            assistant_reply: reply
          })
        });
      } catch (error) {
        console.error("CHAT LOG:", error.message);
      }
    }

    // ==================================
    // EKSTRAKSI MEMORI
    // ==================================

    let memoriesSaved = 0;

    if (
      verifiedUser &&
      message.trim() &&
      message.length <= 4000 &&
      !image
    ) {
      try {
        const extraction = await askGemini({
          message: `
Pesan pengguna:
${message}

Memori sebelumnya:
${memoryText}

Ambil fakta baru yang jelas dinyatakan
dan bermanfaat untuk percakapan mendatang.

Jangan simpan informasi sensitif,
password, token, API key, kesehatan,
atau informasi keuangan.

Jika tidak ada fakta baru, gunakan array kosong.

Balas JSON:
{"memories":["fakta baru"]}
`,
          systemPrompt:
            "Kamu adalah sistem ekstraksi memori. Keluarkan JSON valid saja.",
          json: true
        });

        const parsed = JSON.parse(extraction.reply);

        const newMemories = Array.isArray(parsed.memories)
          ? [...new Set(
              parsed.memories
                .filter(item =>
                  typeof item === "string" &&
                  item.trim().length > 2 &&
                  item.length <= 200
                )
                .map(item => item.trim())
            )].slice(0, 3)
          : [];

        if (newMemories.length) {
          await supabaseRequest("user_memories", {
            method: "POST",
            headers: {
              Prefer: "return=minimal"
            },
            body: JSON.stringify(
              newMemories.map(memory => ({
                user_id: userId,
                memory
              }))
            )
          });

          memoriesSaved = newMemories.length;
        }
      } catch (error) {
        console.error("MEMORY ERROR:", error.message);
      }
    }

    return res.status(200).json({
      reply,
      memoriesSaved,
      finishReason: result.finishReason
    });

  } catch (error) {
    console.error("SENKO SERVER ERROR:", error);

    return res.status(500).json({
      error: error.message || "Terjadi kesalahan server."
    });
  }
        }
                     
