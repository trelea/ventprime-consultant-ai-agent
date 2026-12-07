export function looksLikeQuestion(text: string): boolean {
  const t = (text || "").trim();
  if (!t) return false;
  if (/[?？]/.test(t)) return true;
  if (
    /^(?:ce|cum|care|cand|când|unde|de ce|cat|cât|poate|puteti|puteți|imi puteti|îmi puteți|explica|explicati|explicați|spune|spuneti|spuneți|vreau sa stiu|vreau să știu|arata|arată|compar|what|how|why|when|where|which|can you|could you|tell me|explain|do you|does it|is it|что|как|почему|зачем|когда|где|куда|кому|откуда|сколько|какой|какая|какие|можно|можете|подскажите|расскажите|объясните|хочу понять|хочу узнать|расскажи|покажи)\b/i.test(
      t,
    )
  ) {
    return true;
  }
  // Short follow-up questions often omit "?": "а куда он позвонит", "а на какой номер"
  return /\b(?:куда|какой номер|на какой|почему|зачем|когда|где|сколько|откуда|кому|how come|which number|what number|unde anume|la ce numar|la ce număr|pe ce numar|pe ce număr)\b/i.test(
    t,
  );
}

export function hasLeadDataSignal(text: string): boolean {
  const t = (text || "").trim();
  if (!t) return false;
  if (/\+?[\d][\d\s\-().]{6,20}\d/.test(t)) return true; // phone-like
  if (/\b\d{1,2}\s*(?:camer|room|комнат)/i.test(t)) return true;
  if (/(?:strada|str\.|bloc|bd\.|ap\.|улиц|дом|квартир|адрес|address)/i.test(t))
    return true;
  if (/(?:numele|my name|меня зовут|mă numesc|ma numesc)/i.test(t)) return true;
  return false;
}
