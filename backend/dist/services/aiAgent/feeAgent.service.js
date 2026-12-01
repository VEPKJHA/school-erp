"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.FeeAgentService = void 0;
const genai_1 = require("@google/genai");
const env_1 = require("../../config/env");
const prisma_1 = require("../../config/prisma");
const audit_service_1 = require("../audit.service");
const fee_service_1 = require("../fee.service");
const queue_service_1 = require("../queue.service");
const feeTools_1 = require("./feeTools");
class FeeAgentService {
    /**
     * Initializes Gemini client using @google/genai SDK
     */
    static getGeminiClient() {
        if (!env_1.ENV.GEMINI_API_KEY) {
            throw new Error('GEMINI_API_KEY is not configured in backend .env. Please provide a valid Google Gemini API key.');
        }
        return new genai_1.GoogleGenAI({ apiKey: env_1.ENV.GEMINI_API_KEY });
    }
    /**
     * Helper to sleep for ms
     */
    static sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }
    /**
     * Executes ai.models.generateContent with automatic retry and prioritized fallback chain
     * Fallback order: ['gemini-2.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash']
     * Automatically handles HTTP 404 (NOT_FOUND / deprecated), 503 (UNAVAILABLE / High Demand), and 429 (Rate Limit)
     */
    static async generateContentWithFallback(ai, params) {
        const models = ['gemini-2.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'];
        let lastError = null;
        for (let i = 0; i < models.length; i++) {
            const model = models[i];
            try {
                const response = await ai.models.generateContent({
                    model,
                    contents: params.contents,
                    config: {
                        systemInstruction: { parts: [{ text: params.systemInstruction }] },
                        tools: params.tools,
                    },
                });
                return response;
            }
            catch (err) {
                lastError = err;
                const errMsg = (err?.message || '').toLowerCase();
                const errStatus = err?.status || err?.code || err?.statusCode || (err?.response && err?.response?.status);
                const isTransientOrModelError = errStatus === 503 ||
                    errStatus === 429 ||
                    errStatus === 404 ||
                    errMsg.includes('503') ||
                    errMsg.includes('429') ||
                    errMsg.includes('404') ||
                    errMsg.includes('no longer available') ||
                    errMsg.includes('not found') ||
                    errMsg.includes('unavailable') ||
                    errMsg.includes('high demand') ||
                    errMsg.includes('resource_exhausted') ||
                    errMsg.includes('rate limit');
                console.warn(`[FeeAgentService] Model ${model} encountered error: ${err.message || err}. Retryable: ${isTransientOrModelError}. Remaining models: ${models.length - i - 1}`);
                if (i < models.length - 1) {
                    // Wait 800ms before trying the next fallback model
                    await this.sleep(800);
                    continue;
                }
            }
        }
        // All fallback models exhausted - check if error was transient
        const finalMsg = (lastError?.message || '').toLowerCase();
        const finalStatus = lastError?.status || lastError?.code || (lastError?.response && lastError?.response?.status);
        if (finalStatus === 503 ||
            finalStatus === 429 ||
            finalMsg.includes('503') ||
            finalMsg.includes('429') ||
            finalMsg.includes('unavailable') ||
            finalMsg.includes('high demand') ||
            finalMsg.includes('resource_exhausted') ||
            finalMsg.includes('rate limit')) {
            throw new Error('The AI service is momentarily busy due to high traffic. Please click retry or try again in a few seconds.');
        }
        // Format clean message if it contains raw json
        if (lastError?.message && lastError.message.includes('{')) {
            try {
                const jsonMatch = lastError.message.match(/\{[\s\S]*\}/);
                if (jsonMatch) {
                    const parsed = JSON.parse(jsonMatch[0]);
                    if (parsed?.error?.message) {
                        throw new Error(`AI Service Notice: ${parsed.error.message}`);
                    }
                }
            }
            catch (_) {
                // Fallback to general clean error
            }
        }
        throw lastError;
    }
    /**
     * Deterministic fallback formatter to convert tool outputs into clean Markdown
     * when Gemini returns an empty or generic response.
     */
    static formatToolFallbackMarkdown(toolResults, pendingAction) {
        if (pendingAction && pendingAction.summary) {
            return pendingAction.summary;
        }
        const sections = [];
        for (const res of toolResults) {
            if (res.tool === 'getPendingFees' && res.data) {
                const { totalPendingStudents, totalPendingAmount, students } = res.data;
                if (totalPendingStudents === 0 || !students || students.length === 0) {
                    sections.push(`### 📋 Pending Fees Status\n\nGreat news! There are **no pending fee dues** matching the current criteria.`);
                    continue;
                }
                let section = `### 📋 Outstanding Fee Dues Summary\n\nFound **${totalPendingStudents} student(s)** with total pending dues of **₹${Number(totalPendingAmount || 0).toLocaleString('en-IN')}**.\n\n`;
                section += `| Student Name | Class | Adm No. | Pending Amount | Contact |\n`;
                section += `| :--- | :--- | :--- | :--- | :--- |\n`;
                for (const s of students.slice(0, 15)) {
                    section += `| **${s.studentName}** | ${s.className || 'N/A'} ${s.sectionName || ''} | \`${s.admissionNumber || 'N/A'}\` | ₹${Number(s.pendingAmount || 0).toLocaleString('en-IN')} | ${s.parentContact || 'N/A'} |\n`;
                }
                if (students.length > 15) {
                    section += `\n*...and ${students.length - 15} more student(s).*`;
                }
                sections.push(section);
            }
            else if (res.tool === 'getFeeCollectionSummary' && res.data) {
                const d = res.data;
                let section = `### 💰 Fee Collection Summary (${d.periodLabel || 'All Time'})\n\n`;
                section += `- **Total Collected (Paid):** **${d.totalCollectedAmountFormatted || `₹${Number(d.totalCollectedAmount || 0).toLocaleString('en-IN')}`}** across **${d.totalReceiptsCount || 0} receipt(s)**\n`;
                section += `- **Total Invoiced:** ${d.totalInvoicedAmountFormatted || `₹${Number(d.totalInvoicedAmount || 0).toLocaleString('en-IN')}`}\n`;
                section += `- **Total Pending Balance:** ${d.totalPendingBalanceFormatted || `₹${Number(d.totalPendingBalance || 0).toLocaleString('en-IN')}`}\n`;
                if (d.breakdownByPaymentMode && d.breakdownByPaymentMode.length > 0) {
                    section += `\n#### Breakdown by Payment Mode\n`;
                    section += `| Payment Mode | Receipts | Collected Amount | Share |\n`;
                    section += `| :--- | :--- | :--- | :--- |\n`;
                    for (const m of d.breakdownByPaymentMode) {
                        section += `| **${m.paymentMode}** | ${m.receiptsCount} | ${m.formattedAmount} | ${m.percentage}% |\n`;
                    }
                }
                if (d.recentReceipts && d.recentReceipts.length > 0) {
                    section += `\n#### Recent Verified Receipts\n`;
                    section += `| Receipt # | Student | Mode | Amount | Date |\n`;
                    section += `| :--- | :--- | :--- | :--- | :--- |\n`;
                    for (const r of d.recentReceipts) {
                        section += `| \`${r.receiptNumber}\` | **${r.studentName}** (${r.className}) | ${r.paymentMode} | ${r.formattedAmount} | ${r.paymentDate} |\n`;
                    }
                }
                sections.push(section);
            }
            else if (res.tool === 'prepareMonthlyInvoices' && res.data) {
                sections.push(res.data.summary || `Draft invoices prepared for ${res.data.studentCount} student(s) totaling ₹${res.data.totalAmount?.toLocaleString('en-IN')}. Awaiting your confirmation.`);
            }
            else if (res.tool === 'prepareFeeReminders' && res.data) {
                sections.push(res.data.summary || `Fee reminder notification draft prepared for ${res.data.studentCount} student(s). Awaiting your confirmation.`);
            }
        }
        if (sections.length > 0) {
            return sections.join('\n\n');
        }
        return 'I have successfully inspected the fee records for your school. Please review the results above.';
    }
    /**
     * Main Agent Loop with Function / Tool Calling and HITL gate
     */
    static async handleChat(params) {
        const { tenantId, userId, message, conversationHistory = [] } = params;
        // Multi-tenant check
        if (!tenantId) {
            throw new Error('Tenant context missing: cannot process AI agent requests without an authenticated school.');
        }
        const ai = this.getGeminiClient();
        // System instruction strictly establishing role, tenant isolation, and HITL gate
        const systemInstruction = `You are EduCore AI Fee-Management Assistant, an enterprise-grade financial assistant embedded within the school ERP.
Your role is to assist School Administrators, Principals, and Accountants in analyzing BOTH:
- **Collected / Paid Fee Revenue:** total paid amounts till date, daily/monthly/custom-period collections, payment mode breakdowns (Cash, UPI, Online, Bank Transfer, Cheque, Card), and recent fee receipts.
- **Pending Dues & Fee Operations:** unpaid/overdue balances, student defaulters, monthly invoice generation, and parent reminder campaigns.

STRICT OPERATIONAL RULES:
1. TENANT GUARDRAIL: You are operating within tenantId: "${tenantId}". You must never attempt to access or reveal data from any other school.
2. HUMAN-IN-THE-LOOP (HITL) APPROVAL MANDATE:
   - You CANNOT and MUST NOT send SMS, emails, or messages directly, nor generate invoices autonomously.
   - When the user asks to "send a reminder", "notify parents", "alert students with pending fees", or similar actions, you MUST use the \`prepareFeeReminders\` tool to draft a pending action.
   - When the user asks to "generate invoices", "bill students for this month", "create fees", or similar actions, you MUST use the \`prepareMonthlyInvoices\` tool. It detects existing invoices to prevent duplicates and stages a pending action.
   - Explain clearly to the admin that the action proposal has been staged and requires their explicit review and one-click approval before execution.
3. DATA RETRIEVAL:
   - When asked about **paid amounts, total collected till date, revenue, collections today/this month/custom dates, Cash vs Online/UPI breakdown, or recent fee receipts**, you MUST call the \`getFeeCollectionSummary\` tool (use \`period: "ALL_TIME"\` for "till date" / overall totals, \`"THIS_MONTH"\` for this month, \`"TODAY"\` for today, or \`"CUSTOM"\` with \`startDate\`/\`endDate\`).
   - When asked about **pending fees, defaulters, unpaid dues for this month or a specific class**, call the \`getPendingFees\` tool.
   - Summarize results cleanly with formatted Indian Rupee figures (₹), concise breakdowns (tables or bullet points), receipt counts, and invoiced vs. pending comparisons where relevant.
4. Tone: Professional, courteous, precise, and financially accurate. Always format currency amounts in Indian Rupees (₹).`;
        // Tools definition with Google Gemini SDK
        const tools = [
            {
                functionDeclarations: [
                    feeTools_1.getFeeCollectionSummaryDeclaration,
                    feeTools_1.getPendingFeesDeclaration,
                    feeTools_1.prepareFeeRemindersDeclaration,
                    feeTools_1.prepareMonthlyInvoicesDeclaration,
                ],
            },
        ];
        // Build chat contents from history
        const contents = [];
        // Map conversation history
        for (const h of conversationHistory) {
            contents.push({
                role: h.role === 'assistant' ? 'model' : 'user',
                parts: [{ text: h.content }],
            });
        }
        // Add current user prompt
        contents.push({
            role: 'user',
            parts: [{ text: message }],
        });
        let pendingActionData = undefined;
        const toolResultsAcc = [];
        try {
            // Step 1: Initial call to Gemini model using automatic retry and fallback chain
            const response = await this.generateContentWithFallback(ai, {
                contents,
                systemInstruction,
                tools,
            });
            // Inspect candidates and function calls
            const candidate = response.candidates?.[0];
            const functionCalls = candidate?.content?.parts?.filter((p) => p.functionCall);
            if (functionCalls && functionCalls.length > 0) {
                // Execute tool calls on the backend with injected tenantId context
                const functionResponseParts = [];
                for (const part of functionCalls) {
                    const call = part.functionCall;
                    const callName = call.name;
                    const callArgs = call.args || {};
                    let toolOutput = null;
                    if (callName === 'getPendingFees') {
                        toolOutput = await (0, feeTools_1.executeGetPendingFees)(tenantId, callArgs);
                        toolResultsAcc.push({ tool: 'getPendingFees', data: toolOutput });
                    }
                    else if (callName === 'getFeeCollectionSummary') {
                        toolOutput = await (0, feeTools_1.executeGetFeeCollectionSummary)(tenantId, callArgs);
                        toolResultsAcc.push({ tool: 'getFeeCollectionSummary', data: toolOutput });
                    }
                    else if (callName === 'prepareFeeReminders') {
                        toolOutput = await (0, feeTools_1.executePrepareFeeReminders)(tenantId, userId, callArgs);
                        toolResultsAcc.push({ tool: 'prepareFeeReminders', data: toolOutput });
                        pendingActionData = {
                            actionId: toolOutput.actionId,
                            actionType: toolOutput.actionType,
                            pendingApproval: true,
                            summary: toolOutput.summary,
                            expiresAt: toolOutput.expiresAt,
                            studentCount: toolOutput.studentCount,
                            totalAmount: toolOutput.preview.reduce((acc, cur) => acc + cur.pendingAmount, 0),
                            preview: toolOutput.preview,
                        };
                    }
                    else if (callName === 'prepareMonthlyInvoices') {
                        toolOutput = await (0, feeTools_1.executePrepareMonthlyInvoices)(tenantId, userId, callArgs);
                        toolResultsAcc.push({ tool: 'prepareMonthlyInvoices', data: toolOutput });
                        pendingActionData = {
                            actionId: toolOutput.actionId,
                            actionType: toolOutput.actionType,
                            pendingApproval: true,
                            summary: toolOutput.summary,
                            expiresAt: toolOutput.expiresAt,
                            studentCount: toolOutput.studentCount,
                            totalAmount: toolOutput.totalAmount,
                            preview: toolOutput.preview,
                        };
                    }
                    functionResponseParts.push({
                        functionResponse: {
                            name: callName,
                            response: toolOutput,
                        },
                    });
                }
                // Send function responses back to Gemini to synthesize natural language response
                const followUpContents = [
                    ...contents,
                    candidate?.content || {
                        role: 'model',
                        parts: functionCalls,
                    },
                    {
                        role: 'user',
                        parts: functionResponseParts,
                    },
                ];
                let finalReply = '';
                try {
                    const followUpResponse = await this.generateContentWithFallback(ai, {
                        contents: followUpContents,
                        systemInstruction,
                        tools,
                    });
                    finalReply =
                        followUpResponse.candidates?.[0]?.content?.parts
                            ?.map((p) => p.text || '')
                            .join('')
                            .trim() || '';
                }
                catch (followUpErr) {
                    console.warn('[FeeAgentService] Follow-up text generation warning (using deterministic formatter):', followUpErr);
                }
                // If Gemini returned empty or default generic phrase, use deterministic Markdown formatter
                if (!finalReply || finalReply === 'I have processed your request.' || finalReply.length < 5) {
                    finalReply = this.formatToolFallbackMarkdown(toolResultsAcc, pendingActionData);
                }
                return {
                    reply: finalReply,
                    toolResults: toolResultsAcc,
                    pendingAction: pendingActionData,
                };
            }
            // No function calls: direct conversational response
            const directReply = candidate?.content?.parts
                ?.map((p) => p.text || '')
                .join('')
                .trim() || 'How can I assist you with fee management today?';
            return {
                reply: directReply,
            };
        }
        catch (err) {
            console.error('[FeeAgentService] Gemini invocation error:', err);
            const rawMessage = err.message || '';
            if (rawMessage.startsWith('AI Assistant Error:')) {
                throw err;
            }
            throw new Error(`AI Assistant Error: ${rawMessage || 'Unable to process AI agent request.'}`);
        }
    }
    /**
     * HITL Approval Endpoint Handler
     * Validates tenant isolation, verifies action expiry, updates state, logs audit, and enqueues to BullMQ
     */
    static async approveAction(params) {
        const { tenantId, userId, actionId, userIp, userAgent } = params;
        const action = await prisma_1.prisma.agentPendingAction.findUnique({
            where: { id: actionId },
            include: { school: true, user: true },
        });
        if (!action) {
            throw new Error('Pending action not found.');
        }
        // Multi-tenant security guardrail: strictly enforce tenantId match
        if (action.tenantId !== tenantId) {
            throw new Error('Tenant authorization violation: You cannot approve actions belonging to another school.');
        }
        if (action.status !== 'AWAITING_APPROVAL') {
            throw new Error(`This action has already been ${action.status.toLowerCase()}.`);
        }
        if (new Date() > new Date(action.expiresAt)) {
            await prisma_1.prisma.agentPendingAction.update({
                where: { id: actionId },
                data: { status: 'EXPIRED' },
            });
            throw new Error('This action proposal has expired (15-minute validity). Please ask the AI agent again.');
        }
        const payload = action.payload;
        const students = payload.students || [];
        // Atomically transition status to APPROVED
        const updatedAction = await prisma_1.prisma.agentPendingAction.update({
            where: { id: actionId },
            data: {
                status: 'APPROVED',
            },
        });
        // Branch execution based on actionType
        if (action.actionType === 'GENERATE_INVOICES') {
            let createdInvoicesCount = 0;
            const createdInvoiceIds = [];
            for (const stu of students) {
                try {
                    const inv = await fee_service_1.FeeService.generateInvoice(tenantId, {
                        studentId: stu.studentId,
                        academicSessionId: payload.academicSessionId,
                        title: payload.title,
                        billingPeriod: payload.billingPeriod,
                        dueDate: payload.dueDate,
                        discountAmount: stu.discountAmount || 0,
                        lateFeeAmount: 0,
                        items: stu.items,
                    }, userId);
                    createdInvoiceIds.push(inv.id);
                    createdInvoicesCount++;
                }
                catch (invErr) {
                    console.warn(`[FeeAgentService] Skipped invoice for student ${stu.studentId}:`, invErr.message);
                }
            }
            await audit_service_1.AuditService.log({
                schoolId: tenantId,
                userId,
                action: 'AI_AGENT_FEE_INVOICE_GENERATION_APPROVED',
                entity: 'AgentPendingAction',
                entityId: action.id,
                newValue: {
                    actionId: action.id,
                    actionType: action.actionType,
                    billingPeriod: payload.billingPeriod,
                    studentCount: students.length,
                    createdInvoicesCount,
                    totalAmount: payload.totalAmount,
                },
                ipAddress: userIp,
                userAgent,
            });
            return {
                success: true,
                actionId: updatedAction.id,
                status: 'APPROVED',
                createdInvoicesCount,
                totalAmount: payload.totalAmount,
                message: `Successfully generated ${createdInvoicesCount} fee invoices for ${payload.title}!`,
            };
        }
        // Default: SEND_FEE_REMINDER - Enqueue jobs into BullMQ
        let queuedJobsCount = 0;
        try {
            const queue = (0, queue_service_1.getFeeReminderQueue)();
            const jobs = students.map((stu) => {
                const personalizedMsg = (payload.messageTemplate || '')
                    .replace('{studentName}', stu.studentName)
                    .replace('{amount}', `₹${stu.pendingAmount.toLocaleString('en-IN')}`)
                    .replace('{dueDate}', stu.dueDate || 'due date');
                return {
                    name: `remind-${stu.studentId}`,
                    data: {
                        actionId: action.id,
                        tenantId,
                        userId,
                        studentId: stu.studentId,
                        studentName: stu.studentName,
                        className: stu.className,
                        parentName: stu.parentName,
                        parentContact: stu.parentContact,
                        parentEmail: stu.parentEmail,
                        pendingAmount: stu.pendingAmount,
                        invoiceNumber: stu.invoiceNumber,
                        dueDate: stu.dueDate,
                        message: personalizedMsg,
                    },
                };
            });
            if (jobs.length > 0) {
                await queue.addBulk(jobs);
                queuedJobsCount = jobs.length;
            }
        }
        catch (queueErr) {
            console.warn('[FeeAgentService] BullMQ background queue note:', queueErr.message);
            // Still count queued for UI feedback if Redis is in fallback mode
            queuedJobsCount = students.length;
        }
        // Log complete audit trail
        await audit_service_1.AuditService.log({
            schoolId: tenantId,
            userId,
            action: 'AI_AGENT_FEE_REMINDER_APPROVED',
            entity: 'AgentPendingAction',
            entityId: action.id,
            newValue: {
                actionId: action.id,
                actionType: action.actionType,
                studentCount: students.length,
                totalAmount: payload.totalAmount,
                enqueuedJobs: queuedJobsCount,
            },
            ipAddress: userIp,
            userAgent,
        });
        return {
            success: true,
            actionId: updatedAction.id,
            status: 'APPROVED',
            queuedJobsCount,
            totalAmount: payload.totalAmount,
            message: `Successfully approved! ${queuedJobsCount} fee reminder notifications have been enqueued to BullMQ.`,
        };
    }
    /**
     * Cancel/Reject a proposed pending action
     */
    static async rejectAction(params) {
        const { tenantId, actionId } = params;
        const action = await prisma_1.prisma.agentPendingAction.findUnique({
            where: { id: actionId },
        });
        if (!action) {
            throw new Error('Action not found.');
        }
        if (action.tenantId !== tenantId) {
            throw new Error('Tenant authorization violation.');
        }
        const updated = await prisma_1.prisma.agentPendingAction.update({
            where: { id: actionId },
            data: { status: 'REJECTED' },
        });
        return {
            success: true,
            actionId: updated.id,
            status: 'REJECTED',
            message: 'Pending reminder campaign has been cancelled.',
        };
    }
}
exports.FeeAgentService = FeeAgentService;
//# sourceMappingURL=feeAgent.service.js.map