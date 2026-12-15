"use server";

import { headers } from "next/headers";
import nodemailer from "nodemailer";
import { checkFormToken, isDuplicate, isRateLimited, scoreMessage } from "@/lib/contact-guard";

export type ContactState = {
  status: "idle" | "sent" | "error";
  message: string;
  // Saisie renvoyée en cas d'erreur : React vide le formulaire après chaque envoi.
  values?: Record<"name" | "email" | "company" | "message", string>;
};

const limits = { name: 120, email: 200, company: 200, message: 5000 };

function field(formData: FormData, key: keyof typeof limits) {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim().slice(0, limits[key]) : "";
}

// Envoi par le SMTP défini dans l'environnement du conteneur (voir README).
export async function sendContact(_: ContactState, formData: FormData): Promise<ContactState> {
  const result = await handle(formData);
  if (result.status !== "error") return result;
  const raw = (key: keyof typeof limits) => {
    const value = formData.get(key);
    return typeof value === "string" ? value.slice(0, limits[key]) : "";
  };
  return {
    ...result,
    values: { name: raw("name"), email: raw("email"), company: raw("company"), message: raw("message") },
  };
}

async function handle(formData: FormData): Promise<ContactState> {
  // Aux robots, on répond comme si tout s'était bien passé : rien ne leur indique le filtre.
  const fakeSuccess: ContactState = { status: "sent", message: "Merci, votre message est bien parti." };

  // Champ piège invisible : un humain le laisse vide.
  if (formData.get("website")) return fakeSuccess;

  // Jeton signé posé à l'affichage de la page : absent ou falsifié = envoi direct par un robot.
  const token = checkFormToken(formData.get("token"));
  if (token === "invalid") {
    console.warn("Formulaire de contact : écarté (jeton absent ou invalide)");
    return fakeSuccess;
  }
  if (token === "too-fast") {
    return { status: "error", message: "Un instant : relisez votre message, puis renvoyez-le." };
  }
  if (token === "expired") {
    return { status: "error", message: "La page est ouverte depuis trop longtemps. Rechargez-la puis renvoyez votre message." };
  }

  const ip = (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim() || "inconnue";
  if (isRateLimited(ip)) {
    return { status: "error", message: "Trop de messages envoyés d'ici. Réessayez plus tard ou écrivez-moi sur LinkedIn." };
  }

  const name = field(formData, "name");
  const email = field(formData, "email");
  const company = field(formData, "company");
  const message = field(formData, "message");

  if (!name || !message || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { status: "error", message: "Merci d'indiquer votre nom, un e-mail valide et votre message." };
  }

  const verdict = scoreMessage({ name, email, company, message });
  if (verdict.spam || isDuplicate(`${email}\n${message}`)) {
    console.warn(`Formulaire de contact : écarté (${verdict.reasons.join(" ; ") || "doublon"})`);
    return fakeSuccess;
  }
  // Un seul signal faible : le message passe, marqué pour pouvoir le filtrer dans la boîte.
  const suspect = verdict.reasons.length > 0;

  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM, CONTACT_TO } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) {
    console.error("Formulaire de contact : SMTP non configuré");
    return {
      status: "error",
      message: "L'envoi est momentanément indisponible. Écrivez-moi sur LinkedIn en attendant.",
    };
  }

  // Avec un relais comme Brevo, l'identifiant SMTP n'est pas une adresse d'expédition.
  const sender = SMTP_FROM ?? SMTP_USER;
  const port = Number(SMTP_PORT ?? 465);
  const transport = nodemailer.createTransport({
    host: SMTP_HOST,
    port,
    // Nom annoncé au serveur (EHLO) : sans lui, c'est l'identifiant du conteneur Docker, que le
    // relais SMTP de Google refuse parfois (421 4.7.0).
    name: "nicolasrevel.fr",
    secure: port === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });

  try {
    await transport.sendMail({
      from: `"nicolasrevel.fr" <${sender}>`,
      to: CONTACT_TO ?? sender,
      replyTo: { name, address: email },
      subject: `${suspect ? "[spam ?] " : ""}Contact : ${name}${company ? ` (${company})` : ""}`,
      text: `${message}\n\n${name}\n${email}${company ? `\n${company}` : ""}${
        suspect ? `\n\n-- \nSignal anti-spam : ${verdict.reasons.join(" ; ")}` : ""
      }`,
    });
  } catch (error) {
    console.error("Formulaire de contact : échec de l'envoi", error);
    return {
      status: "error",
      message: "L'envoi a échoué. Réessayez dans un instant ou écrivez-moi sur LinkedIn.",
    };
  }

  return { status: "sent", message: "Merci, votre message est bien parti. Je vous réponds sous 48 h." };
}
