export type ProblemWelcomeLang = "ro" | "ru" | "en";

export const PROBLEM_WELCOME_MESSAGES: Record<ProblemWelcomeLang, string> = {
  ro: `Bună ziua! 👋

Geamurile se aburesc, pervazurile sunt umede, apare mucegaiul, iar în apartament este mereu înăbușitor? Când gătiți, sunteți nevoiți să deschideți geamurile chiar și iarna, pierzând căldura?

Vă oferim o soluție accesibilă ca preț și eficientă, care vă va ajuta să scăpați de aceste probleme și să vă bucurați de aer proaspăt pe tot parcursul anului, fără pierderi semnificative de căldură, consum de energie electrică și întreținere complicată.

Scopul nostru nu este doar să vă vindem un sistem de ventilație, ci să vă rezolvăm problema!

Spuneți-ne, vă rog, în câte camere observați astfel de probleme?`,
  ru: `Здравствуйте! 👋

Запотевают окна, мокрые подоконники, появляется плесень, а в квартире постоянно душно? При приготовлении пищи приходится открывать окна даже зимой, теряя тепло?

Мы предлагаем вам доступное по цене и эффективное решение, которое поможет избавиться от этих проблем и наслаждаться свежим воздухом круглый год, без значительных потерь тепла, затрат на электричество и сложного обслуживания.

Наша задача — не просто продать вам вентиляцию, а решить вашу проблему!

Подскажите, пожалуйста, в скольких комнатах у вас наблюдаются подобные проблемы?`,
  en: `Hello! 👋

Windows fog up, windowsills are damp, mold appears, and it's always stuffy in the apartment? When cooking, do you have to open the windows even in winter, losing heat?

We offer you an affordable and effective solution that will help you get rid of these problems and enjoy fresh air all year round, without significant heat loss, electricity costs, or complicated maintenance.

Our goal is not just to sell you ventilation, but to solve your problem!

Please tell us, in how many rooms do you notice such problems?`,
};

export const PROBLEM_WELCOME_PRICE_APPEND: Record<ProblemWelcomeLang, string> = {
  ro: "Preț orientativ: de la 1500 lei/supapă cu instalare, aproximativ 3000 lei pentru ventilarea completă a unei camere.",
  ru: "Ориентировочная цена: от 1500 лей за клапан с установкой, около 3000 лей за полную вентиляцию комнаты.",
  en: "Orientative price: from 1500 MDL per valve with installation, about 3000 MDL for full ventilation of one room.",
};

export const INITIAL_PROBLEM_MEDIA_SLUGS = [
  "6_corner_mold_humidity_ventilation",
  "1_nursery_dual_valve_ventilation",
] as const;

export function getProblemWelcomeMessage(lang: string): string {
  const l = (lang || "ro").toLowerCase();
  if (l === "ru" || l === "en") return PROBLEM_WELCOME_MESSAGES[l];
  return PROBLEM_WELCOME_MESSAGES.ro;
}

export function getProblemWelcomePriceAppend(lang: string): string {
  const l = (lang || "ro").toLowerCase();
  if (l === "ru" || l === "en") return PROBLEM_WELCOME_PRICE_APPEND[l];
  return PROBLEM_WELCOME_PRICE_APPEND.ro;
}

export function isPriceQueryText(text: string): boolean {
  return /pret|preț|cost|cat costa|cât costă|price|сколько|стоит|цен|тариф/i.test(
    text || "",
  );
}

export function mentionsVentilationProblem(text: string): boolean {
  const t = (text || "").toLowerCase();
  if (!t.trim()) return false;
  return (
    /mucegai|mold|плесен/i.test(t) ||
    /condens|condensation|конденсат/i.test(t) ||
    /umiditate|umezeal|humidity|damp|влаж|сырост/i.test(t) ||
    /aer\s*proasp[aă]t|fresh\s*air|свеж/i.test(t) ||
    /lipsa\s*aer|stuffy|înăbușitor|inabușitor|нет\s*воздуха/i.test(t) ||
    /aer\s*(greu|inchis|închis)/i.test(t)
  );
}