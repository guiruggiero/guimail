// Imports
import * as Sentry from "@sentry/node";
import {GoogleGenAI, FunctionCallingConfigMode} from "@google/genai";
import {getPrompt} from "./utils/langfuse.js";
import {onRequest} from "firebase-functions/v2/https";
import PostalMime from "postal-mime";
import {htmlToText} from "./utils/htmlToText.js";
import MailComposer from "nodemailer/lib/mail-composer";
import {
  definition as addToCalendarDef,
  handler as addToCalendarHandler,
} from "./tools/addToCalendar.js";
import {
  definition as summarizeEmailDef,
  handler as summarizeEmailHandler,
} from "./tools/summarizeEmail.js";
import {
  definition as addToBudgetDef,
  handler as addToBudgetHandler,
} from "./tools/addToBudget.js";
import {
  definition as addToSplitwiseDef,
  handler as addToSplitwiseHandler,
} from "./tools/addToSplitwise.js";
import {
  definition as addReminderDef,
  handler as addReminderHandler,
} from "./tools/addReminder.js";
import {
  definition as addToTrelloDef,
  handler as addToTrelloHandler,
} from "./tools/addToTrello.js";
import {
  definition as editTrelloCardDef,
  handler as editTrelloCardHandler,
} from "./tools/editTrelloCard.js";
import {
  definition as askClaudeCodeDef,
  handler as askClaudeCodeHandler,
} from "./tools/askClaudeCode.js";
import {
  definition as addStockLoanToSheetDef,
  handler as addStockLoanToSheetHandler,
} from "./tools/addStockLoanToSheet.js";

// Initializations
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  dataCollection: {
    userInfo: false,
    cookies: false,
    urlQueryParams: false,
    databaseQueryData: false,
  },
  tracesSampleRate: 1.0,
  enableLogs: true,
});
const ai = new GoogleGenAI({apiKey: process.env.GEMINI_API_KEY});

// Separators in the email body: quoted reply history and forwarded message
const gmailReply = /^On .+ wrote:$/im; // Gmail reply
const gmailForward = /^-+\s*forwarded message\s*-+/im; // Gmail forward

// Model configuration
const modelConfig = {
  model: "gemini-3.8-flash",
  config: {
    thinkingConfig: {
      thinkingLevel: "medium",
    },
    tools: [{
      functionDeclarations: [
        addToCalendarDef,
        summarizeEmailDef,
        addToBudgetDef,
        addToSplitwiseDef,
        addReminderDef,
        addToTrelloDef,
        editTrelloCardDef,
        askClaudeCodeDef,
      ],
    }],
    toolConfig: {
      functionCallingConfig: {
        mode: FunctionCallingConfigMode.ANY,
      },
    },
  },
};

// Tool handlers
const toolHandlers = {
  [addToCalendarDef.name]: addToCalendarHandler,
  [summarizeEmailDef.name]: summarizeEmailHandler,
  [addToBudgetDef.name]: addToBudgetHandler,
  [addToSplitwiseDef.name]: addToSplitwiseHandler,
  [addReminderDef.name]: addReminderHandler,
  [addToTrelloDef.name]: addToTrelloHandler,
  [editTrelloCardDef.name]: editTrelloCardHandler,
  [askClaudeCodeDef.name]: askClaudeCodeHandler,
  [addStockLoanToSheetDef.name]: addStockLoanToSheetHandler,
};

// Firebase function configuration
const functionConfig = {
  cors: true,
  maxInstances: 2,
  timeoutSeconds: 420, // 7 minutes
  memory: "512MiB",
};

export const guimail = onRequest(functionConfig, async (request, response) => {
  Sentry.logger.info("[4] Function: started");

  // Authenticate worker
  const authHeader = request.headers.authorization;
  const expectedToken = `Bearer ${process.env.WORKER_SECRET}`;
  if (authHeader !== expectedToken) {
    Sentry.logger.warn("Request not authenticated", {
      authHeaderPresent: !!authHeader,
      requestQuery: request.query,
    });

    response.status(401).send("Request not authenticated");

    await Sentry.flush(2000);
    return;
  }

  // Extract information from request
  const {from, subject: originalSubject, messageID, references} = request.query;
  const raw = request.rawBody;

  // Warn if threading metadata is missing
  if (!messageID) {
    Sentry.logger.warn("[4a] Function: missing messageID", {
      originalSubject, references,
    });
  }

  // Extract body from message
  let body;
  let messageBody;
  try {
    // Parse the message stream
    const parser = new PostalMime();
    body = await parser.parse(raw);

    // Use text body if it exists, otherwise the HTML body
    messageBody = body.text || body.html;
    if (!messageBody) throw new Error("Message has no text or HTML body");

    Sentry.logger.info("[5] Function: message body", {
      messageBodyLength: messageBody.length,
    });
  } catch (error) {
    Sentry.captureException(error, {contexts: {
      raw: raw.toString().slice(0, 500),
    }});

    response.status(500).send("Body extraction error");

    await Sentry.flush(2000);
    return;
  }

  // Extract session ID embedded in the reply body
  const claudeCodeSessionId =
    messageBody.match(/\[guimail-claudeCode:([^\]]+)\]/)?.[1];
  const trelloCardId = messageBody.match(/\[guimail-trello:([^\]]+)\]/)?.[1];

  // Forwarded email taken from the parsed body
  const plainBody = body.text || htmlToText(body.html);
  const forwardIndex = plainBody.search(gmailForward);
  const forwardedContent = forwardIndex >= 0 ?
    plainBody.slice(forwardIndex).trim() : undefined;

  let toolCall;
  let handler;
  // Short-circuit to Claude Code for multi-turn sessions
  if (claudeCodeSessionId) {
    Sentry.logger.info("[6-7] Function: skipping Gemini, session continuation");

    // Strip quoted reply history
    const separatorIndex = messageBody.search(
      new RegExp(`${gmailReply.source}|${gmailForward.source}`, "im"),
    );
    const typedInstruction = separatorIndex > 0 ?
      messageBody.slice(0, separatorIndex).trim() : messageBody.trim();
    toolCall = {
      name: askClaudeCodeDef.name,
      args: {typedInstruction, confidence: 1},
    };
    handler = askClaudeCodeHandler;
  } else {
    // Get model prompt
    let instructions;
    try {
      const promptResponse = await getPrompt("Guimail");
      instructions = promptResponse.prompt;

      Sentry.logger.info("[6] Function: prompt fetched", {
        version: promptResponse.version,
      });
    } catch (error) {
      Sentry.captureException(error);

      response.status(502).send("Prompt fetching error");

      await Sentry.flush(2000);
      return;
    }

    // Detect the stock loan case; body.subject decodes MIME encoding
    const subjectStr = body.subject ?? originalSubject ?? "";
    const isStockLoanEmail =
      /btg pactual/i.test(subjectStr) && /aluguel/i.test(subjectStr);
    const stockLoanAttachments = isStockLoanEmail ?
      (body.attachments ?? []).filter((attachment) =>
        /stockloan.*\.pdf$/i.test(attachment.filename ?? "")) :
      [];

    // Warn if the subject matched but no attachment did
    if (isStockLoanEmail && stockLoanAttachments.length === 0) {
      Sentry.logger.warn("[6a] Function: stock loan subject, no PDF matched", {
        attachments: (body.attachments ?? []).map((attachment) => ({
          filename: attachment.filename,
          mimeType: attachment.mimeType,
        })),
      });
    }

    // Call Gemini
    let result;
    try {
      if (stockLoanAttachments.length > 0) {
        result = await ai.models.generateContent({
          model: modelConfig.model,
          config: {
            ...modelConfig.config,
            systemInstruction: instructions,
            tools: [{functionDeclarations: [addStockLoanToSheetDef]}],
            toolConfig: {
              functionCallingConfig: {
                mode: FunctionCallingConfigMode.ANY,
              },
            },
          },
          contents: stockLoanAttachments.map((attachment) => ({
            inlineData: {
              mimeType: "application/pdf",
              data: Buffer.from(attachment.content).toString("base64"),
            },
          })),
        });
      } else {
        result = await ai.models.generateContent({
          ...modelConfig,
          config: {
            ...modelConfig.config,
            systemInstruction: instructions,
          },
          contents: messageBody,
        });
      }

      // Validate tool call
      if (!result?.functionCalls || result.functionCalls.length === 0) {
        throw new Error("No tool call returned");
      }
      toolCall = result.functionCalls[0];
      handler = toolHandlers[toolCall.name];
      if (!handler) {
        throw new Error(`Unknown tool returned: ${toolCall.name}`);
      }

      Sentry.logger.info("[7] Function: Gemini called",
        {toolName: toolCall.name});
    } catch (error) {
      Sentry.captureException(error, {contexts: {
        geminiResult: result,
        messageBody: messageBody.slice(0, 500),
      }});

      response.status(502).send("Gemini call error");

      await Sentry.flush(2000);
      return;
    }
  }

  // Execute appropriate tool handler
  let toolResult;
  try {
    toolResult = await handler(
      toolCall.args, {claudeCodeSessionId, trelloCardId, forwardedContent},
    );
  } catch (error) {
    Sentry.captureException(error, {contexts: {
      toolName: toolCall?.name,
      partialResult: toolResult,
    }});

    // Allow worker to retry on Google Sheets API errors
    const errorCode = (toolCall.name === "addToBudget") ? 502 : 500;
    response.status(errorCode).send("Tool handler error");

    await Sentry.flush(2000);
    return;
  }

  // Create message back, set fields for threading
  const subjectStr = body.subject ?? originalSubject ?? "";
  const subject = subjectStr.trim().toLowerCase().startsWith("re:") ?
    subjectStr : `Re: ${subjectStr}`; // Add "Re:" prefix
  const newReferences = [references, messageID].filter(Boolean).join(" ");

  // Build plain text and HTML sections in standard order:
  // main text → optional link → optional confidence → sign-off
  const textSections = [toolResult.text];
  const htmlSections = toolResult.html ?
    [toolResult.html] :
    toolResult.text.split("\n\n").map((s) => `<p>${s}</p>`);

  // Append optional link
  if (toolResult.link) {
    textSections.push(toolResult.link.url);
    htmlSections.push(
      `<p><a href="${toolResult.link.url}">${toolResult.link.label}</a></p>`,
    );
  }

  // Append confidence score when provided
  if (toolResult.confidence !== undefined) {
    const confidenceLine = `Confidence = ${toolResult.confidence}%`;
    textSections.push(confidenceLine);
    htmlSections.push(`<p>${confidenceLine}</p>`);
  }

  textSections.push("Thank you for using Guimail!");
  htmlSections.push("<p>Thank you for using Guimail!</p>");

  // Embed session ID in hidden span in HTML
  if (toolResult.claudeCodeSessionId) {
    const marker = `[guimail-claudeCode:${toolResult.claudeCodeSessionId}]`;
    textSections.push(marker);
    htmlSections.push(`<span style="display:none">${marker}</span>`);
  }

  // Embed Trello card ID in hidden span, for multi-turn edits
  if (toolResult.trelloCardId) {
    const marker = `[guimail-trello:${toolResult.trelloCardId}]`;
    textSections.push(marker);
    htmlSections.push(`<span style="display:none">${marker}</span>`);
  }

  // Base message configuration
  const replyConfig = {
    from: `"Guimail" <${process.env.EMAIL_GUIMAIL}>`,
    to: from,
    subject,
    inReplyTo: messageID,
    references: newReferences,
    text: textSections.join("\n\n"),
    html: htmlSections.join(""),
  };

  // Construct and send reply
  let rawReply;
  try {
    rawReply = await new Promise((resolve, reject) => {
      new MailComposer(replyConfig).compile().build((error, message) => {
        if (error) return reject(error);
        return resolve(message.toString());
      });
    });

    response.status(200).send(rawReply);

    Sentry.logger.info("[9] Function: done", {toolType: toolResult.type});

    await Sentry.flush(2000);
  } catch (error) {
    Sentry.captureException(error, {contexts: {
      toolResultType: toolResult.type,
    }});

    response.status(500).send("Reply creation error");

    await Sentry.flush(2000);
  }
});
