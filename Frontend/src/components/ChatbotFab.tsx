import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { X, Maximize2, Minimize2, TrendingUp, Mic, MicOff, Volume2, VolumeX } from "lucide-react";
import { LineChart, Line, BarChart, Bar, PieChart, Pie, Cell, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from "recharts";
import { InteractiveComparisonChart } from "@/components/InteractiveComparisonChart";

type Msg = {
  role: "user" | "bot";
  text?: string;
  structured?: any;
  chart_config?: any;
  database_detected?: string;  // Which database was used
  ts: number;
};

const CHART_COLORS = ["#0B74B0", "#75479C", "#BD3861", "#10B981", "#F59E0B"];

export default function ChatbotFab() {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [messages, setMessages] = useState<Msg[]>([]);  // Single message array, no channels
  const [isLoading, setIsLoading] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  // Interactive chart state
  const [showCompanySelector, setShowCompanySelector] = useState<number | null>(null); // Track which chart
  const [availableCompanies, setAvailableCompanies] = useState<string[]>([]);
  const [selectedCompanies, setSelectedCompanies] = useState<Set<string>>(new Set());
  const [interactiveChartData, setInteractiveChartData] = useState<{ labels: string[], values: number[] } | null>(null);

  // Voice State
  const [isListening, setIsListening] = useState(false);
  const [voiceMode, setVoiceMode] = useState(true); // TTS auto-speak enabled by default
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const audioContextRef = useRef<AudioContext | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null);
  const GROQ_API_KEY = "your_groq_api_key_here";

  useEffect(() => {
    return () => {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
        mediaRecorderRef.current.stop();
      }
      if (rafIdRef.current) clearInterval(rafIdRef.current);
      if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
        audioContextRef.current.close();
      }
      if (ttsAudioRef.current) {
        ttsAudioRef.current.pause();
        ttsAudioRef.current.currentTime = 0;
      }
      window.speechSynthesis.cancel(); // Stop fallback native speaking if any
    };
  }, []);

  const toggleListen = async () => {
    if (isListening) {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
        mediaRecorderRef.current.stop();
      }
      setIsListening(false);
      if (rafIdRef.current) clearInterval(rafIdRef.current);
      if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
        audioContextRef.current.close();
      }
    } else {
      try {
        if (ttsAudioRef.current) {
          ttsAudioRef.current.pause();
          ttsAudioRef.current.currentTime = 0;
        }
        window.speechSynthesis.cancel(); // Stop the bot from speaking if the user interrupts
        
        // Also tell backend to stop winsound streaming
        fetch("/api/voice/stop", { method: "POST" }).catch(console.error);
        
        setInput(""); // Clear previous input
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const mediaRecorder = new MediaRecorder(stream);
        mediaRecorderRef.current = mediaRecorder;
        audioChunksRef.current = [];

        // Setup AudioContext for Silence Detection
        const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
        audioContextRef.current = audioContext;
        const analyser = audioContext.createAnalyser();
        analyser.fftSize = 2048; // Higher resolution for time domain
        
        const source = audioContext.createMediaStreamSource(stream);
        source.connect(analyser);
        
        const dataArray = new Uint8Array(analyser.fftSize);
        let silenceStartTime: number | null = null;
        let hasSpoken = false;
        
        // Calibration variables
        let maxAmbientRms = 0;
        let calibrationTicks = 0;

        const checkAudioLevel = () => {
          // If we are no longer listening, stop the interval
          if (!mediaRecorderRef.current || mediaRecorderRef.current.state !== 'recording') {
            if (rafIdRef.current) clearInterval(rafIdRef.current);
            return;
          }

          analyser.getByteTimeDomainData(dataArray);
          let sumSquares = 0.0;
          for (let i = 0; i < dataArray.length; i++) {
            const norm = (dataArray[i] - 128) / 128.0;
            sumSquares += norm * norm;
          }
          const rms = Math.sqrt(sumSquares / dataArray.length);

          // Calibrate ambient room noise for the first 10 ticks (500ms)
          if (calibrationTicks < 10) {
            if (rms > maxAmbientRms) maxAmbientRms = rms;
            calibrationTicks++;
            return;
          }

          // Dynamic Threshold: at least 0.015, or 1.5x the ambient noise floor
          const threshold = Math.max(0.015, maxAmbientRms * 1.5);

          if (rms > threshold) { 
            silenceStartTime = null; // User is speaking, reset timer
            hasSpoken = true;
          } else {
            if (silenceStartTime === null) {
              silenceStartTime = Date.now();
            } else {
              const silenceDuration = Date.now() - silenceStartTime;
              // Stop after 3 seconds of silence if they spoke, or 6 seconds if they never spoke
              const limit = hasSpoken ? 3000 : 6000;
              
              if (silenceDuration > limit) {
                if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
                  mediaRecorderRef.current.stop();
                }
                setIsListening(false);
                if (rafIdRef.current) clearInterval(rafIdRef.current);
                if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
                  audioContextRef.current.close();
                }
              }
            }
          }
        };
        
        // Use setInterval instead of requestAnimationFrame so it runs even if tab is unfocused
        rafIdRef.current = window.setInterval(checkAudioLevel, 50) as unknown as number;

        mediaRecorder.ondataavailable = (event) => {
          if (event.data.size > 0) {
            audioChunksRef.current.push(event.data);
          }
        };

        mediaRecorder.onstop = async () => {
          const audioBlob = new Blob(audioChunksRef.current, { type: 'audio/webm' });
          stream.getTracks().forEach(track => track.stop()); // Stop mic
          
          setIsLoading(true);
          const formData = new FormData();
          formData.append("file", audioBlob, "audio.webm");
          formData.append("model", "whisper-large-v3");
          formData.append("language", "en"); // Force English transcription
          
          try {
            const response = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
              method: "POST",
              headers: {
                "Authorization": `Bearer ${GROQ_API_KEY}`
              },
              body: formData
            });
            const data = await response.json();
            if (data.text) {
              setInput(data.text);
              setTimeout(() => send(data.text), 100);
            }
          } catch (error) {
            console.error("Groq Whisper Error:", error);
            alert("Error transcribing audio with Groq Whisper API.");
          } finally {
            setIsLoading(false);
          }
        };

        mediaRecorder.start();
        setIsListening(true);
      } catch (error) {
        console.error("Error accessing microphone:", error);
        alert("Could not access microphone.");
      }
    }
  };

  const speak = async (text: string) => {
    if (!voiceMode) return;
    
    // Cancel any ongoing speech
    if (ttsAudioRef.current) {
      ttsAudioRef.current.pause();
      ttsAudioRef.current.currentTime = 0;
    }
    window.speechSynthesis.cancel();
    
    // Clean text for natural speech
    let cleanText = text
      .replace(/={2,}/g, " ")
      .replace(/-{2,}/g, " ")
      .replace(/\*{2,}/g, " ")
      .replace(/_{2,}/g, " ")
      .replace(/(?:\bSub:\s*)+/gi, "Subject: ")
      .replace(/(?:\bDate:\s*)+/gi, "Date: ")
      .replace(/\bltd\b/gi, "limited")
      .replace(/[#~`|]/g, "")
      .replace(/📊|🔍|💡|💬/g, "")
      .replace(/\n/g, ". ")
      .replace(/\.{2,}/g, ".")
      .replace(/\s{2,}/g, " ")
      .trim();

    if (!cleanText) return;

    try {
      // Call our new Coqui TTS backend endpoint
      const response = await fetch("/api/voice/speak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: cleanText })
      });

      if (!response.ok) {
        console.error("Coqui TTS Error:", await response.text());
        return;
      }

      const audioBlob = await response.blob();
      const audioUrl = URL.createObjectURL(audioBlob);
      const audio = new Audio(audioUrl);
      
      ttsAudioRef.current = audio;
      
      try {
        await audio.play();
      } catch (playErr) {
        console.error("Playback blocked by browser:", playErr);
      }
    } catch (err) {
      console.error("Failed to fetch Coqui TTS:", err);
    }
  };

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, open]);

  const parseSampleQuestions = (text?: string) => {
    if (!text || !text.includes("Sample questions you can ask:")) {
      return { mainText: text || "", sampleQuestions: [] as string[] };
    }

    const [mainText, sampleBlock = ""] = text.split("Sample questions you can ask:");
    const sampleQuestions = sampleBlock
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.replace(/^\d+\.\s*/, "").trim())
      .filter(Boolean);

    return { mainText: mainText.trim(), sampleQuestions };
  };

  // Auto-detect database from query
  const detectDatabase = (query: string): string => {
    const lowerQuery = query.toLowerCase();

    // Check for explicit database mentions
    if (lowerQuery.includes("bse") || lowerQuery.includes("stock") || lowerQuery.includes("equity")) {
      return "bse";
    }
    if (lowerQuery.includes("sebi") || lowerQuery.includes("securities") || lowerQuery.includes("regulatory")) {
      return "sebi";
    }
    if (lowerQuery.includes("rbi") || lowerQuery.includes("reserve bank") || lowerQuery.includes("monetary")) {
      return "rbi";
    }

    // Default to 'all' if not specified
    return "all";
  };

  const send = async (text?: string) => {
    const content = (text ?? input).trim();
    if (!content || isLoading) return;

    const u: Msg = { role: "user", text: content, ts: Date.now() };
    setMessages((prev) => [...prev, u]);
    setInput("");
    setIsLoading(true);

    try {
      // Auto-detect database from user query
      const detectedDb = detectDatabase(content);

      // Add loading message
      const loadingMsg: Msg = {
        role: "bot",
        text: "Analyzing your query...",
        ts: Date.now() + 1
      };
      setMessages((prev) => [...prev, loadingMsg]);

      const normalize = (s: string) =>
        (s || "")
          .replace(/Â/g, "")
          .replace(/â€¢|•/g, "-")
          .replace(/â€"|–|—/g, "-")
          .replace(/â€˜/g, "'")
          .replace(/â€™/g, "'")
          .replace(/â€œ/g, "\"")
          .replace(/â€/g, "\"")
          .replace(/â€¦/g, "…");

      const res = await fetch("/api/chat/message", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: content,
          session_id: "session_unified",
          database: detectedDb,  // Send detected database
        }),
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const data = await res.json();

      // Remove loading message and add actual response
      setMessages((prev) => {
        const withoutLoading = prev.slice(0, -1);

        // Parse backend response format
        let structured = null;
        let chart_config = null;
        let responseText = "";

        // CRITICAL FIX: Backend returns table/chart data in data.structured field!
        const responseData = data.structured || data;

        // Prefer nested chart_config from ChatResponse when present.
        if (responseData.chart_config) {
          chart_config = {
            chart_type: responseData.chart_config.chart_type || "bar",
            title: responseData.chart_config.title || "Chart",
            data: responseData.chart_config.data || { labels: [], values: [] }
          };
          responseText = responseData.response || data.response || responseData.chart_config.title || "";
        }
        // Handle backend-native chart response: {response_type: "chart", chart_type: "bar", data: {...}}
        else if (responseData.response_type === "chart") {
          // Backend returns chart in this format
          chart_config = {
            chart_type: responseData.chart_type || "bar",
            title: responseData.title || "Chart",
            data: responseData.data || { labels: [], values: [] }
          };
          responseText = responseData.message || responseData.title || "";
        }
        // Handle table response: {response_type: "table", columns: [...], rows: [[...]]}
        else if (responseData.response_type === "table" && responseData.columns && responseData.rows) {
          // Convert rows array to array of objects
          structured = responseData.rows.map((row: any[]) => {
            const obj: any = {};
            responseData.columns.forEach((col: string, idx: number) => {
              obj[col] = row[idx];
            });
            return obj;
          });
          responseText = responseData.title || responseData.message || `Found ${responseData.total_count || responseData.rows.length} results`;
        }
        // Handle text response
        else {
          responseText = data.response || "";
          // Don't set structured if it's the raw table/chart object
          if (responseData.response_type !== "table" && responseData.response_type !== "chart" && !responseData.chart_config) {
            structured = Array.isArray(responseData) ? responseData : null;
          }
        }

        const botMsg: Msg = {
          role: "bot",
          text: normalize(responseText),
          structured: structured,
          chart_config: chart_config,
          database_detected: detectedDb,  // Store which DB was used
          ts: Date.now(),
        };
        
        // Auto-speak the response if voice mode is on
        if (voiceMode && botMsg.text) {
          // Parse out the sample questions so the bot doesn't read them out loud
          let textToSpeak = botMsg.text;
          if (textToSpeak.includes("Sample questions you can ask:")) {
            textToSpeak = textToSpeak.split("Sample questions you can ask:")[0].trim();
          }
          setTimeout(() => speak(textToSpeak || "Here are your results."), 100);
        }

        return [...withoutLoading, botMsg];
      });
    } catch (error) {
      setMessages((prev) => {
        const withoutLoading = prev.slice(0, -1);
        return [
          ...withoutLoading,
          {
            role: "bot",
            text: "Sorry, an error occurred while processing your request. Please try again.",
            ts: Date.now(),
          },
        ];
      });
    } finally {
      setIsLoading(false);
    }
  };

  // Fetch companies for interactive chart
  const fetchCompaniesForChart = async (title: string) => {
    const monthMatch = title?.match(/\((\w+)\s+(\d{4})\)/);
    const params = new URLSearchParams();
    if (monthMatch) {
      const monthNames = ['January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'];
      const monthNum = monthNames.indexOf(monthMatch[1]) + 1;
      if (monthNum > 0) params.append('month', monthNum.toString());
      params.append('year', monthMatch[2]);
    }

    try {
      const res = await fetch(`/api/companies?${params.toString()}`);
      const data = await res.json();
      setAvailableCompanies(data.companies || []);
    } catch (err) {
      console.error('Failed to fetch companies:', err);
    }
  };

  // Toggle company selection
  const toggleCompany = async (company: string, messageIndex: number, config: any) => {
    const newSelected = new Set(selectedCompanies);

    if (newSelected.has(company)) {
      newSelected.delete(company);
    } else {
      newSelected.add(company);
    }
    setSelectedCompanies(newSelected);

    // Fetch updated chart data
    const monthMatch = config.title?.match(/\((\w+)\s+(\d{4})\)/);
    const params = new URLSearchParams();
    params.append('companies', Array.from(newSelected).join(','));

    if (monthMatch) {
      const monthNames = ['January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'];
      const monthNum = monthNames.indexOf(monthMatch[1]) + 1;
      if (monthNum > 0) params.append('month', monthNum.toString());
      params.append('year', monthMatch[2]);
    }

    try {
      const res = await fetch(`/api/compare?${params.toString()}`);
      const data = await res.json();

      // Update the message with new chart data
      setMessages(prev => prev.map((msg, idx) => {
        if (idx === messageIndex && msg.chart_config) {
          return {
            ...msg,
            chart_config: {
              ...msg.chart_config,
              data: {
                labels: data.labels,
                values: data.values
              }
            }
          };
        }
        return msg;
      }));
    } catch (err) {
      console.error('Failed to update chart:', err);
    }
  };

  // Render chart function
  const renderChart = (config: any, messageIndex: number) => {
    if (!config || !config.data) return null;

    const chartData = config.data.labels?.map((label: string, idx: number) => ({
      name: label,
      value: config.data.values?.[idx] || 0,
    })) || [];

    // Check if this is a comparison chart
    const isComparison = config.title?.toLowerCase().includes('comparison');
    const isThisChartOpen = showCompanySelector === messageIndex;

    if (isComparison && config.chart_type === "bar") {
      const monthMatch = config.title?.match(/\((\w+)\s+(\d{4})\)/);
      const monthNames = ['January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'];
      const month = monthMatch ? monthNames.indexOf(monthMatch[1]) + 1 : undefined;
      const year = monthMatch ? Number(monthMatch[2]) : undefined;

      return (
        <InteractiveComparisonChart
          initialData={{
            labels: config.data.labels || [],
            values: config.data.values || [],
          }}
          title={config.title || "Notification Comparison"}
          month={month && month > 0 ? month : undefined}
          year={year}
        />
      );
    }

    return (
      <div className="w-full min-w-[600px] mt-3 bg-white p-4 rounded-lg border">
        <div className="flex justify-between items-center mb-3">
          <div className="text-sm font-semibold">{config.title || "Chart"}</div>
          {isComparison && (
            <button
              onClick={() => {
                if (isThisChartOpen) {
                  setShowCompanySelector(null);
                } else {
                  setShowCompanySelector(messageIndex);
                  setSelectedCompanies(new Set(config.data.labels || []));
                  fetchCompaniesForChart(config.title);
                }
              }}
              className="text-xs px-3 py-1 bg-blue-500 text-white rounded hover:bg-blue-600 transition"
            >
              {isThisChartOpen ? 'Hide' : 'Add/Remove Companies'}
            </button>
          )}
        </div>

        {isThisChartOpen && isComparison && (
          <div className="mb-4 p-3 bg-gray-50 rounded border max-h-40 overflow-y-auto">
            <div className="text-xs font-semibold mb-2">Select Companies:</div>
            <div className="grid grid-cols-2 gap-2">
              {availableCompanies.map(company => (
                <label key={company} className="flex items-center text-xs cursor-pointer hover:bg-gray-100 p-1 rounded">
                  <input
                    type="checkbox"
                    checked={selectedCompanies.has(company)}
                    onChange={() => toggleCompany(company, messageIndex, config)}
                    className="mr-2"
                  />
                  <span className="truncate" title={company}>{company}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        <ResponsiveContainer width="100%" height={350}>
          {config.chart_type === "line" ? (
            <LineChart data={chartData}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e0e0e0" />
              <XAxis
                dataKey="name"
                tick={{ fontSize: 11 }}
                angle={-25}
                textAnchor="end"
                height={80}
                interval={0}
              />
              <YAxis tick={{ fontSize: 11 }} />
              <Tooltip contentStyle={{ backgroundColor: 'white', border: '1px solid #ccc', borderRadius: '4px' }} />
              <Line type="monotone" dataKey="value" stroke={CHART_COLORS[0]} strokeWidth={2} dot={{ fill: CHART_COLORS[0], r: 4 }} />
            </LineChart>
          ) : config.chart_type === "bar" ? (
            chartData.length === 0 ? (
              <div className="h-[320px] flex items-center justify-center rounded-lg border border-dashed border-slate-300 bg-slate-50 text-sm text-slate-500">
                No chart data available.
              </div>
            ) : (
              <BarChart data={chartData} margin={{ top: 5, right: 20, bottom: 60, left: 20 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e0e0e0" />
                <XAxis
                  dataKey="name"
                  tick={{ fontSize: 11 }}
                  angle={-25}
                  textAnchor="end"
                  height={80}
                  interval={0}
                />
                <YAxis tick={{ fontSize: 11 }} />
                <Tooltip
                  contentStyle={{ backgroundColor: 'white', border: '1px solid #ccc', borderRadius: '4px' }}
                  formatter={(value: any) => [`${value} notifications`, 'Count']}
                />
                <Bar dataKey="value" radius={[6, 6, 0, 0]}>
                  {chartData.map((entry: any, index: number) => (
                    <Cell key={`cell-${index}`} fill={CHART_COLORS[index % CHART_COLORS.length]} />
                  ))}
                </Bar>
              </BarChart>
            )
          ) : config.chart_type === "pie" ? (
            <PieChart>
              <Pie
                data={chartData}
                cx="50%"
                cy="50%"
                labelLine={false}
                label={({ name, percent }) => `${name}: ${(percent * 100).toFixed(0)}%`}
                outerRadius={80}
                fill="#8884d8"
                dataKey="value"
              >
                {chartData.map((entry: any, index: number) => (
                  <Cell key={`cell-${index}`} fill={CHART_COLORS[index % CHART_COLORS.length]} />
                ))}
              </Pie>
              <Tooltip contentStyle={{ backgroundColor: 'white', border: '1px solid #ccc', borderRadius: '4px' }} />
            </PieChart>
          ) : null}
        </ResponsiveContainer>
      </div>
    );
  };

  return (
    <>
      {/* FAB */}
      <div className="fixed bottom-6 right-20 z-50 flex items-center gap-3">
        <button
          onClick={() => setOpen(true)}
          className="relative w-28 h-28 rounded-full shadow-lg flex items-center justify-center hover:scale-105 transition-transform"
          style={{
            background:
              "linear-gradient(#ffffff, #ffffff) padding-box, linear-gradient(135deg, #0B74B0, #75479C, #BD3861) border-box",
            border: "2px solid transparent",
          }}
        >
          <Avatar className="h-24 w-24">
            <AvatarImage src="/avatar.jpg" />
            <AvatarFallback>AI</AvatarFallback>
          </Avatar>
        </button>
      </div>

      {/* CHAT WINDOW */}
      {open && (
        <div className="fixed inset-0 z-50">
          <div className="absolute inset-0 bg-black/20" onClick={() => setOpen(false)} />
          <div className={expanded ? "absolute inset-4" : "absolute bottom-6 right-6 w-[480px]"}>
            <Card className="h-full rounded-2xl overflow-hidden border-2" style={{ borderColor: "#0B74B0" }}>
              <CardHeader className="relative h-20 bg-gradient-to-r from-[#0B74B0] via-[#4A5FA8] to-[#75479C] text-white shadow-lg">
                <div className="flex items-center justify-between h-full px-2">
                  <div className="flex items-center gap-3">
                    <div className="w-12 h-12 rounded-full bg-white/20 backdrop-blur-sm flex items-center justify-center">
                      <TrendingUp size={24} className="text-white" />
                    </div>
                    <div>
                      <h3 className="font-bold text-xl tracking-wide">AEGIS Intelligence</h3>
                      <p className="text-xs opacity-95 font-medium">Regulatory Insights & Market Analytics</p>
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={() => {
                        const newMode = !voiceMode;
                        setVoiceMode(newMode);
                        if (!newMode) {
                          if (ttsAudioRef.current) {
                            ttsAudioRef.current.pause();
                            ttsAudioRef.current.currentTime = 0;
                          }
                          window.speechSynthesis.cancel();
                          // Also tell backend to stop winsound streaming
                          fetch("/api/voice/stop", { method: "POST" }).catch(console.error);
                        }
                      }}
                      className="p-2 hover:bg-white/20 rounded-lg transition-all duration-200"
                      title={voiceMode ? "Mute Voice Responses" : "Enable Voice Responses"}
                    >
                      {voiceMode ? <Volume2 size={20} className="text-green-300" /> : <VolumeX size={20} className="opacity-70" />}
                    </button>
                    <button
                      onClick={() => setExpanded(!expanded)}
                      className="p-2 hover:bg-white/20 rounded-lg transition-all duration-200"
                      title={expanded ? "Minimize" : "Maximize"}
                    >
                      {expanded ? <Minimize2 size={20} /> : <Maximize2 size={20} />}
                    </button>
                    <button
                      onClick={() => setOpen(false)}
                      className="p-2 hover:bg-white/20 rounded-lg transition-all duration-200"
                      title="Close"
                    >
                      <X size={20} />
                    </button>
                  </div>
                </div>
              </CardHeader>

              <CardContent className="pt-4 h-[calc(100%-5rem)] flex flex-col overflow-hidden">
                {/* Messages Area - FIXED: Added proper overflow scrolling */}
                <div
                  className="flex-1 overflow-y-auto overflow-x-hidden border rounded-lg p-3 mb-3 scroll-smooth"
                  style={{ background: "#f7fafc", maxHeight: expanded ? "calc(100vh - 200px)" : "400px" }}
                >
                  {messages.length === 0 && (
                    <div className="text-center text-gray-500 text-sm mt-8">
                      <div className="mb-4">
                        <TrendingUp size={48} className="mx-auto text-[#0B74B0] opacity-50" />
                      </div>
                      <p className="font-semibold mb-2">Welcome to AEGIS AI Assistant</p>
                      <p className="text-xs mb-4">I'll automatically detect which database to query</p>
                      <div className="text-left space-y-2">
                        <p className="text-xs font-semibold">Try asking:</p>
                        <button
                          onClick={() => send("Show me Adani Green notifications")}
                          className="block w-full text-left px-3 py-2 bg-white rounded hover:bg-gray-100 text-xs"
                        >
                          "Show me Adani Green notifications"
                        </button>
                        <button
                          onClick={() => send("What are the latest SEBI updates?")}
                          className="block w-full text-left px-3 py-2 bg-white rounded hover:bg-gray-100 text-xs"
                        >
                          "What are the latest SEBI updates?"
                        </button>
                        <button
                          onClick={() => send("Show RBI policy updates")}
                          className="block w-full text-left px-3 py-2 bg-white rounded hover:bg-gray-100 text-xs"
                        >
                          "Show RBI policy updates"
                        </button>
                      </div>
                    </div>
                  )}

                  {messages.map((m, i) => (
                    <div key={i} className={`mb-3 flex ${m.role === "user" ? "justify-end" : "justify-start"}`}>
                      <div className={`${m.chart_config ? 'max-w-[95%]' : 'max-w-[85%]'} rounded-xl px-4 py-3 ${m.role === "user"
                        ? "bg-gradient-to-r from-[#0B74B0] to-[#75479C] text-white"
                        : "bg-white border shadow-sm"
                        }`}>
                        {(() => {
                          const { mainText, sampleQuestions } = parseSampleQuestions(m.text);

                          return (
                            <>
                              {/* Database Detection Badge */}
                              {m.role === "bot" && m.database_detected && m.database_detected !== "all" && (
                                <div className="text-xs mb-2 inline-block px-2 py-1 rounded bg-blue-100 text-blue-700 font-semibold">
                                  📊 {m.database_detected.toUpperCase()} Data
                                </div>
                              )}

                              {/* Text Content - Don't show if chart is present (to avoid duplicate title) */}
                              {mainText && !m.chart_config && (
                                <div className="text-sm whitespace-pre-wrap">{mainText}</div>
                              )}

                              {/* Clickable sample questions for unrelated-query fallback */}
                              {m.role === "bot" && sampleQuestions.length > 0 && !m.chart_config && (
                                <div className="mt-3 space-y-2">
                                  <div className="text-xs font-semibold text-slate-600">Sample questions you can ask:</div>
                                  <div className="flex flex-wrap gap-2">
                                    {sampleQuestions.map((question) => (
                                      <button
                                        key={question}
                                        onClick={() => send(question)}
                                        disabled={isLoading}
                                        className="rounded-full border border-slate-200 bg-slate-50 px-3 py-2 text-left text-xs text-slate-700 transition hover:border-[#0B74B0] hover:bg-blue-50 hover:text-[#0B74B0] disabled:cursor-not-allowed disabled:opacity-60"
                                      >
                                        {question}
                                      </button>
                                    ))}
                                  </div>
                                </div>
                              )}

                              {/* Table Content */}
                              {m.structured && Array.isArray(m.structured) && (
                                (() => {
                                  const rows = m.structured;
                                  const cols = Object.keys(rows[0] || {});

                                  return (
                                    <div className="overflow-auto max-h-[320px] mt-2">
                                      <table className="min-w-full text-xs border-collapse">
                                        <thead className="sticky top-0 bg-gray-100">
                                          <tr>
                                            {cols.map((c) => (
                                              <th key={c} className="px-2 py-2 border text-left font-semibold">
                                                {c}
                                              </th>
                                            ))}
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {rows.map((r: any, idx: number) => (
                                            <tr key={idx} className={idx % 2 ? "bg-gray-50" : ""}>
                                              {cols.map((c) => (
                                                <td key={c} className="px-2 py-2 border whitespace-pre-wrap">
                                                  {String(r[c] ?? "")}
                                                </td>
                                              ))}
                                            </tr>
                                          ))}
                                        </tbody>
                                      </table>
                                    </div>
                                  );
                                })()
                              )}

                              {/* Chart Content */}
                              {m.chart_config && renderChart(m.chart_config, i)}
                            </>
                          );
                        })()}
                      </div>
                    </div>
                  ))}
                  <div ref={endRef} />
                </div>

                {/* Input Area */}
                <div className="flex gap-2">
                  <Button
                    onClick={toggleListen}
                    variant="outline"
                    className={`px-3 ${isListening ? "bg-red-50 text-red-500 border-red-200 animate-pulse" : "bg-gray-50 text-gray-500"}`}
                    title={isListening ? "Listening..." : "Click to speak"}
                  >
                    {isListening ? <Mic size={20} /> : <MicOff size={20} />}
                  </Button>
                  <Input
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && !e.shiftKey && send()}
                    placeholder={isListening ? "Listening..." : "Ask about BSE, SEBI, or RBI data..."}
                    disabled={isLoading || isListening}
                    className="flex-1"
                  />
                  <Button
                    onClick={() => send()}
                    disabled={isLoading || !input.trim()}
                    className="bg-gradient-to-r from-[#0B74B0] to-[#75479C]"
                  >
                    {isLoading ? "..." : "Send"}
                  </Button>
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
