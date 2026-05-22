
from fastapi import APIRouter, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel
import os
import io
import re
import logging
import wave
import queue
import threading
import uuid
import numpy as np
from num2words import num2words

from dotenv import load_dotenv
load_dotenv(os.path.join(os.path.dirname(__file__), "..", ".env"))

# Facebook MMS-VITS TTS (onecxi/mms-english-female-indic)
try:
    import torch
    from transformers import VitsModel, AutoTokenizer
    MMS_AVAILABLE = True
except ImportError:
    MMS_AVAILABLE = False

router = APIRouter(prefix="/api")
logger = logging.getLogger(__name__)

# Cached model + tokenizer (loaded once, reused forever)
_mms_model = None
_mms_tokenizer = None

# TTS configuration from .env
TTS_MODEL_NAME = os.getenv("TTS_MODEL", "onecxi/mms-english-female-indic")
TTS_SAMPLE_RATE = int(os.getenv("TTS_SAMPLE_RATE", "16000"))

# Thread safety locks and state for active playback session
current_playback_id = None
playback_lock = threading.Lock()

# ──────────────────────────────────────────────────────────────
# Text Normalization — convert numbers, dates, currencies, etc.
# into spoken English words so the TTS can pronounce them clearly
# ──────────────────────────────────────────────────────────────

MONTH_NAMES = {
    1: "January", 2: "February", 3: "March", 4: "April",
    5: "May", 6: "June", 7: "July", 8: "August",
    9: "September", 10: "October", 11: "November", 12: "December"
}

def _ordinal_word(n: int) -> str:
    """Convert an integer to its ordinal word form (1 → first, 22 → twenty second)."""
    return num2words(n, to="ordinal")

def _year_to_words(year: int) -> str:
    """Convert a year number to natural spoken form.
    2024 → twenty twenty four, 1999 → nineteen ninety nine,
    2000 → two thousand, 2005 → two thousand five."""
    if 2000 <= year <= 2009:
        return num2words(year)
    elif 2010 <= year <= 2099:
        hi = year // 100  # 20
        lo = year % 100    # 24
        return num2words(hi) + " " + num2words(lo)
    elif 1000 <= year <= 1999:
        hi = year // 100
        lo = year % 100
        if lo == 0:
            return num2words(hi) + " hundred"
        return num2words(hi) + " " + num2words(lo)
    return num2words(year)

def _number_to_words(n_str: str) -> str:
    """Convert a number string (integer or decimal) to words."""
    try:
        if "." in n_str:
            parts = n_str.split(".")
            integer_part = num2words(int(parts[0]))
            # Read decimal digits individually for clarity
            decimal_part = " ".join(num2words(int(d)) for d in parts[1])
            return f"{integer_part} point {decimal_part}"
        else:
            return num2words(int(n_str))
    except (ValueError, Exception):
        return n_str

def normalize_text_for_speech(text: str) -> str:
    """
    Pre-process text so that VITS TTS can pronounce dates, numbers,
    currencies, times, percentages, ordinals, and abbreviations clearly.
    """

    # 1) Dates: DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY
    def _replace_date_dmy(m):
        d, sep, mo, y = m.group(1), m.group(2), m.group(3), m.group(4)
        day = int(d)
        month = int(mo)
        year = int(y)
        if 1 <= month <= 12 and 1 <= day <= 31:
            return f"{_ordinal_word(day)} {MONTH_NAMES[month]} {_year_to_words(year)}"
        return m.group(0)
    text = re.sub(r'\b(\d{1,2})([/\-\.])(\d{1,2})\2(\d{4})\b', _replace_date_dmy, text)

    # 2) Dates: YYYY-MM-DD (ISO format)
    def _replace_date_iso(m):
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if 1 <= mo <= 12 and 1 <= d <= 31:
            return f"{_ordinal_word(d)} {MONTH_NAMES[mo]} {_year_to_words(y)}"
        return m.group(0)
    text = re.sub(r'\b(\d{4})-(\d{2})-(\d{2})\b', _replace_date_iso, text)

    # 3) Dates: "Month DD, YYYY" or "Month DD YYYY" (e.g. "May 21, 2026")
    month_pattern = '|'.join(MONTH_NAMES.values())
    def _replace_date_named(m):
        month_name = m.group(1)
        day = int(m.group(2))
        year = int(m.group(3))
        return f"{_ordinal_word(day)} {month_name} {_year_to_words(year)}"
    text = re.sub(
        rf'\b({month_pattern})\s+(\d{{1,2}}),?\s+(\d{{4}})\b',
        _replace_date_named, text
    )

    # 4) Time: 3:30 PM, 14:00, 2:15 AM
    def _replace_time(m):
        hour = int(m.group(1))
        minute = int(m.group(2))
        ampm = m.group(3) or ""
        hour_word = num2words(hour)
        if minute == 0:
            min_word = "o clock"
        else:
            min_word = num2words(minute)
        return f"{hour_word} {min_word} {ampm}".strip()
    text = re.sub(r'\b(\d{1,2}):(\d{2})\s*(AM|PM|am|pm|A\.M\.|P\.M\.)?\b', _replace_time, text)

    # 5) Currency: ₹1,500 or $100.50 or Rs. 2000
    def _replace_currency(m):
        symbol = m.group(1)
        amount_str = m.group(2).replace(",", "")
        currency_map = {"₹": "rupees", "$": "dollars", "€": "euros", "£": "pounds"}
        # Handle Rs/Rs./INR prefix
        currency_name = currency_map.get(symbol, "")
        if not currency_name:
            sym_lower = symbol.lower().rstrip(".")
            if sym_lower in ("rs", "inr"):
                currency_name = "rupees"
            elif sym_lower == "usd":
                currency_name = "dollars"
            else:
                currency_name = symbol
        amount_words = _number_to_words(amount_str)
        return f"{amount_words} {currency_name}"
    text = re.sub(
        r'([₹$€£]|Rs\.?|INR|USD)\s*([\d,]+\.?\d*)',
        _replace_currency, text, flags=re.IGNORECASE
    )

    # 6) Percentages: 25%, 3.5%
    def _replace_percent(m):
        return _number_to_words(m.group(1)) + " percent"
    text = re.sub(r'([\d,]+\.?\d*)%', _replace_percent, text)

    # 7) Ordinals: 1st, 2nd, 3rd, 4th, 21st, etc.
    def _replace_ordinal(m):
        return _ordinal_word(int(m.group(1)))
    text = re.sub(r'\b(\d+)(st|nd|rd|th)\b', _replace_ordinal, text, flags=re.IGNORECASE)

    # 8) Large numbers with commas: 1,500 → fifteen hundred, 10,00,000 → ten lakh
    def _replace_comma_number(m):
        num_str = m.group(0).replace(",", "")
        try:
            return num2words(int(num_str))
        except Exception:
            return m.group(0)
    text = re.sub(r'\b\d{1,3}(?:,\d{2,3})+\b', _replace_comma_number, text)

    # 9) Standalone plain numbers (integers and decimals) that are left
    def _replace_plain_number(m):
        return _number_to_words(m.group(0))
    text = re.sub(r'\b\d+\.?\d*\b', _replace_plain_number, text)

    # 10) Common title/word abbreviations (expand to full words)
    word_abbreviations = {
        "Dr.": "Doctor", "Mr.": "Mister", "Mrs.": "Misses", "Ms.": "Miss",
        "Sr.": "Senior", "Jr.": "Junior", "Prof.": "Professor",
        "vs.": "versus", "etc.": "etcetera", "i.e.": "that is",
        "e.g.": "for example", "approx.": "approximately",
        "govt.": "government", "dept.": "department",
        "no.": "number", "No.": "Number",
    }
    for abbr, expansion in word_abbreviations.items():
        text = text.replace(abbr, expansion)

    # 11) Auto-detect any ALL-CAPS words (2-6 letters) and spell them out PHONETICALLY
    #     This guarantees the TTS engine will pronounce the letters individually.
    LETTER_PRONUNCIATION = {
        'A': 'ay', 'B': 'bee', 'C': 'see', 'D': 'dee', 'E': 'ee', 'F': 'eff', 
        'G': 'jee', 'H': 'aitch', 'I': 'eye', 'J': 'jay', 'K': 'kay', 'L': 'ell', 
        'M': 'em', 'N': 'en', 'O': 'oh', 'P': 'pee', 'Q': 'cue', 'R': 'are', 
        'S': 'ess', 'T': 'tee', 'U': 'you', 'V': 'vee', 'W': 'double u', 
        'X': 'ex', 'Y': 'why', 'Z': 'zee'
    }
    
    def _spell_out_caps(m):
        word = m.group(0)
        # Convert each letter to its phonetic spelling, separated by spaces
        return " ".join([LETTER_PRONUNCIATION.get(char, char) for char in word])
        
    text = re.sub(r'\b[A-Z]{2,6}\b', _spell_out_caps, text)

    # 12) Clean up extra whitespace
    text = re.sub(r'\s+', ' ', text).strip()

    return text


class SpeakRequest(BaseModel):
    text: str

def get_mms_model():
    """Load the Facebook MMS-VITS model and tokenizer (lazy, one-time init)."""
    global _mms_model, _mms_tokenizer
    if _mms_model is None:
        if not MMS_AVAILABLE:
            raise RuntimeError(
                "transformers or torch not installed. "
                "Run: pip install transformers torch"
            )
        try:
            logger.info(f"Loading MMS-VITS model: {TTS_MODEL_NAME} ...")
            _mms_tokenizer = AutoTokenizer.from_pretrained(TTS_MODEL_NAME)
            _mms_model = VitsModel.from_pretrained(TTS_MODEL_NAME)
            
            # Speaking rate (1.0 is default, 1.05 is slightly faster)
            _mms_model.config.speaking_rate = 1.05
            
            _mms_model.eval()
            logger.info(
                f"MMS-VITS model loaded successfully. "
                f"Sample rate: {TTS_SAMPLE_RATE} Hz, Speed: {_mms_model.config.speaking_rate}x"
            )
        except Exception as e:
            logger.error(f"Failed to load MMS-VITS model: {e}")
            raise e
    return _mms_model, _mms_tokenizer


def synthesize_text(text: str) -> bytes:
    """
    Synthesize a text string into WAV bytes using MMS-VITS.
    Normalizes numbers/dates/currencies before synthesis.
    Returns raw WAV file bytes ready for playback.
    """
    model, tokenizer = get_mms_model()

    # Normalize text so TTS can speak dates, numbers, etc. clearly
    normalized = normalize_text_for_speech(text)
    logger.debug(f"Normalized text: {normalized[:100]}...")

    inputs = tokenizer(normalized, return_tensors="pt")

    with torch.no_grad():
        output = model(**inputs)

    # output.waveform shape: (1, num_samples)
    waveform = output.waveform.squeeze(0).cpu().numpy()

    # Normalize and convert to 16-bit PCM
    waveform = np.clip(waveform, -1.0, 1.0)
    pcm_data = (waveform * 32767.0).astype(np.int16)

    # Package into WAV container
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav_file:
        wav_file.setnchannels(1)
        wav_file.setsampwidth(2)  # 16-bit
        wav_file.setframerate(TTS_SAMPLE_RATE)
        wav_file.writeframes(pcm_data.tobytes())

    return buffer.getvalue()


def split_text_by_length(text: str, max_chars: int = 200) -> list:
    """
    Splits text into chunks of at most max_chars, breaking at sentence or space boundaries.
    """
    import re
    # Split text into sentences using standard punctuation spacing
    sentences = re.split(r'(?<=[.!?])\s+', text)
    chunks = []
    current_chunk = ""
    
    for sentence in sentences:
        sentence = sentence.strip()
        if not sentence:
            continue
        
        # If the sentence itself is too long, split it by spaces
        if len(sentence) > max_chars:
            if current_chunk:
                chunks.append(current_chunk.strip())
                current_chunk = ""
            
            words = sentence.split(' ')
            sub_chunk = ""
            for word in words:
                if len(sub_chunk) + len(word) + 1 > max_chars:
                    if sub_chunk:
                        chunks.append(sub_chunk.strip())
                    sub_chunk = word
                else:
                    sub_chunk = (sub_chunk + " " + word).strip()
            if sub_chunk:
                current_chunk = sub_chunk
        else:
            # If adding this sentence would exceed the limit, push current_chunk
            if len(current_chunk) + len(sentence) + 1 > max_chars:
                chunks.append(current_chunk.strip())
                current_chunk = sentence
            else:
                current_chunk = (current_chunk + " " + sentence).strip()
                
    if current_chunk:
        chunks.append(current_chunk.strip())
        
    return [c for c in chunks if c]

def play_queue_worker(audio_queue, playback_id):
    """
    Background worker thread that consumes WAV byte streams from the queue
    and plays them sequentially on PC speakers.
    """
    global current_playback_id
    try:
        import winsound
    except ImportError:
        logger.warning("winsound not available (non-Windows system). Queue player worker exiting.")
        return

    logger.info(f"Playback worker started for session: {playback_id}")
    while True:
        try:
            # Wait for next synthesized audio chunk (using a large 300s timeout to support slow CPUs)
            chunk_data = audio_queue.get(timeout=300)
            
            # None is a sentinel signaling end of synthesis
            if chunk_data is None:
                logger.info(f"End of stream sentinel received. Exiting player thread: {playback_id}")
                break
                
            # If a newer voice request preempted this one, stop playing immediately
            if current_playback_id != playback_id:
                logger.info(f"Playback session {playback_id} preempted. Exiting player thread.")
                break
                
            # Play the WAV bytes synchronously inside this background worker thread
            winsound.PlaySound(chunk_data, winsound.SND_MEMORY)
            audio_queue.task_done()
            
        except queue.Empty:
            logger.warning(f"Playback queue timed out. Exiting player thread: {playback_id}")
            break
        except Exception as play_err:
            logger.error(f"Error in playback worker thread: {play_err}")
            break

@router.post("/voice/speak")
async def speak(request: SpeakRequest):
    global current_playback_id
    if not request.text:
        raise HTTPException(status_code=400, detail="Text is required")
    
    try:
        # Ensure model is loaded (will lazy-load on first call)
        get_mms_model()
        
        # MMS-VITS is fast — use larger chunks (200 chars) for natural-sounding output
        text_chunks = split_text_by_length(request.text, max_chars=200)
        logger.info(f"Split input text into {len(text_chunks)} chunks for pipelined streaming.")
        
        # Generate a unique session ID for this speak request
        playback_id = str(uuid.uuid4())
        with playback_lock:
            current_playback_id = playback_id
            
        # Cancel any currently active audio output on the speaker sound card instantly
        try:
            import winsound
            winsound.PlaySound(None, winsound.SND_PURGE)
        except Exception:
            pass
            
        # Create a thread-safe communication queue for pipelined audio chunks
        audio_queue = queue.Queue()
        
        # Start the background player worker thread
        player_worker = threading.Thread(
            target=play_queue_worker,
            args=(audio_queue, playback_id),
            daemon=True
        )
        player_worker.start()
        
        # Start the synthesis pipeline thread to process and stream chunks in the background
        def synthesis_pipeline():
            global current_playback_id
            try:
                for idx, chunk in enumerate(text_chunks):
                    # Abort if a newer request preempted this synthesis process
                    if current_playback_id != playback_id:
                        logger.info(f"Synthesis pipeline preempted. Stopping chunk {idx + 1} processing.")
                        return
                        
                    logger.info(f"Synthesizing chunk {idx + 1}/{len(text_chunks)} ({len(chunk)} chars): {chunk[:45]}...")
                    
                    # Synthesize this chunk using MMS-VITS
                    chunk_wav_bytes = synthesize_text(chunk)
                    
                    # Push to playback queue (instantly triggers speaker play for this chunk)
                    audio_queue.put(chunk_wav_bytes)
                    logger.info(f"Successfully streamed chunk {idx + 1} to queue.")
                    
                # Signal player thread that synthesis is completely finished
                audio_queue.put(None)
                
            except Exception as pipeline_err:
                logger.error(f"Error in synthesis pipeline: {pipeline_err}")
                audio_queue.put(None)
                
        # Fire up the synthesis pipeline thread
        threading.Thread(target=synthesis_pipeline, daemon=True).start()
        
        return {
            "status": "success", 
            "message": f"MMS-VITS voice streaming initiated ({TTS_MODEL_NAME}).", 
            "chunks_count": len(text_chunks),
            "sample_rate": TTS_SAMPLE_RATE
        }

    except Exception as e:
        logger.error(f"Speak endpoint initialization error: {e}")
        import traceback
        logger.error(traceback.format_exc())
        raise HTTPException(status_code=500, detail=str(e))

@router.post("/voice/stop")
async def stop_voice():
    """Immediately halts any active TTS playback on the backend."""
    global current_playback_id
    with playback_lock:
        current_playback_id = None
        
    try:
        import winsound
        winsound.PlaySound(None, winsound.SND_PURGE)
    except Exception as e:
        logger.warning(f"Could not stop winsound: {e}")
        
    return {"status": "success", "message": "Voice playback stopped."}
