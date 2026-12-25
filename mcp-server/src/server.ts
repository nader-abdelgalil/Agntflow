import "dotenv/config";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import express from "express";
import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import crypto from "crypto";
import { pool } from "./db.js";

const app = express();
// app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok", service: "mcp-server-native" });
});

const extractApiKey = (req: Request): string | undefined => {
    const headerKey = req.headers["x-mcp-api-key"];
    if (typeof headerKey === "string") {
        const rawHeaderKey = headerKey.trim();
        if (rawHeaderKey.length === 64) {
            return rawHeaderKey;
        }
    }

    const authHeader = req.headers["authorization"];
    if (typeof authHeader === "string") {
        const matchAuthKey = authHeader.trim().match(/^Bearer\s+(\S+)$/i);
        const cleanAuthKey = matchAuthKey?.[1]?.trim();
        if (cleanAuthKey?.length === 64) {
            return cleanAuthKey;
        }
    }

    return undefined;
};

// 1. Middleware to authenticate incoming requests using the MCP API Key
const authenticateMCP = (req: Request, res: Response, next: NextFunction): void => {
    const MCP_API_KEY = process.env.MCP_API_KEY ? process.env.MCP_API_KEY : "";
    const rawAPIKEY = MCP_API_KEY ? MCP_API_KEY.trim() : "";
    const cleanAPIKey = rawAPIKEY && rawAPIKEY.length === 64 ? rawAPIKEY : null;

    if (!cleanAPIKey) {
        console.warn("[MCP Auth] Server Security Error: MCP API Key is not configured.")
        res.status(500).json({ error: "MISSING_MCP_API_KEY" });
        return;
    }

    const providedKey = extractApiKey(req);
    if (!providedKey) {
        console.warn("[MCP Auth] Unauthorized: Invalid MCP API Key.")
        res.status(401).json({ error: "INVALID_MCP_API_KEY" });
        return;
    }

    const expectedHash = crypto.createHash("sha256").update(rawAPIKEY, "utf8").digest();
    const providedHash = crypto.createHash("sha256").update(providedKey, "utf8").digest();

    if (!crypto.timingSafeEqual(expectedHash, providedHash)) {
        console.warn("[MCP Auth] Unauthorized: Invalid MCP API Key.")
        res.status(401).json({ error: "INVALID_MCP_API_KEY" });
        return;
    }

    next();
};

app.use("/mcp", authenticateMCP);

function createMcpServer() {
    const server = new McpServer({
        name: "PM-Store-Tools",
        version: "1.0.0",
    });

    // 1. Upsert Lead Tool: Insert a new customer lead or update existing basic info by clean phone number
    server.registerTool(
        "upsert_lead",
        {
            description: "Insert a new customer lead or update existing basic info by phone number without overwriting active statuses",
            inputSchema: {
                phone: z.string().min(10).max(15).describe("Customer phone number"),
                fullName: z.string().min(6).max(100).optional().describe("Customer full name"),
                userName: z.string().min(6).max(100).optional().describe("Customer username"),
            }
        },
        async ({ phone, fullName, userName }) => {
            const rawPhone = typeof phone === "string" ? phone.trim() : "";
            const cleanPhone = rawPhone.length >= 10 && rawPhone.length <= 15 ? rawPhone : null; 
            
            const rawFullName = typeof fullName === "string" ? fullName.trim() : "";
            const cleanFullName = rawFullName.length >= 6 && rawFullName.length <= 100 ? rawFullName : null; 

            const rawUserName = typeof userName === "string" ? userName.trim() : "";
            const cleanUserName = rawUserName.length >= 6 && rawUserName.length <= 100 ? rawUserName : null; 

            if (!cleanPhone) {
                return {
                    isError: true, 
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: false, 
                            error: "INVALID_INPUTS", 
                            message: "Valid phone is required"
                        }) 
                    }] 
                };
            }

            try {
                const param = [cleanPhone, cleanFullName, cleanUserName];

                const query = `
                    INSERT INTO public.leads (phone, full_name, user_name, lead_status)
                    VALUES ($1, $2, $3, 'BOT_ACTIVE'::lead_status_enum)
                    ON CONFLICT (phone)
                    DO UPDATE SET
                        full_name = COALESCE($2, public.leads.full_name),
                        user_name = COALESCE($3, public.leads.user_name)
                    RETURNING id;
                `;
                
                const res = await pool.query(query, param);

                if (!res.rows[0]?.id) {
                    return { 
                        isError: true, 
                        content: [{ 
                            type: "text", 
                            text: JSON.stringify({ 
                                success: false, 
                                error: "LEAD_NOT_FOUND" 
                            })
                        }] 
                    };
                }

                return { 
                    isError: false,
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({
                            success: true,
                            leadId: res.rows[0]?.id ?? null
                        }) 
                    }] 
                };

            } catch (error: unknown) {
                console.error("[MCP upsert_lead]: query failed", { phone: cleanPhone || null, error } );

                return {
                    isError: true,
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: false, 
                            error: "FAILED_TO_UPSERT_LEAD"
                        }) 
                    }]
                };
            }
        }
    );

    // 2. Update Lead Info Tool: Safely update lead personal details, secondary phone, email, or delivery address for a verified lead
    server.registerTool(
        "update_lead_info",
        {
            description: "Update lead personal details, secondary phone, email, or delivery address for a verified lead; mandatory request whenever client confirmed the order",
            inputSchema: {
                leadId: z.number().int().min(1).max(1000000).describe("Trusted Lead ID from session context"),
                phone: z.string().min(10).max(15).describe("Primary customer phone number"),
                fullName: z.string().min(6).max(100).optional().describe("Customer full name"),
                email: z.string().min(6).max(100).optional().describe("Customer email address"),
                secondaryPhone: z.string().min(10).max(15).optional().describe("Alternative phone number"),
                deliveryAddress: z.string().min(10).max(400).optional().describe("Customer delivery address")
            }
        },
        async ({ leadId, phone, fullName, email, secondaryPhone, deliveryAddress }) => {
            const cleanLeadId = typeof leadId === "number" && Number.isInteger(leadId) && leadId > 0 && leadId <= 1000000 ? leadId : null;

            const rawPhone = typeof phone === "string" ? phone.trim() : "";
            const cleanPhone = rawPhone.length >= 10 && rawPhone.length <= 15 ? rawPhone : null; 
            
            if (!cleanPhone || !cleanLeadId) {
                return {
                    isError: true, 
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: false, 
                            error: "INVALID_INPUTS",
                            message: "Valid phone and lead ID are required",
                            leadId: cleanLeadId ?? null 
                        }) 
                    }]
                };
            }

            const rawFullName = typeof fullName === "string" ? fullName.trim() : "";
            const cleanFullName = rawFullName.length >= 6 && rawFullName.length <= 100 ? rawFullName : null; 

            const rawEmail = typeof email === "string" ? email.trim() : "";
            const hasInvalidEmail = rawEmail.length > 0 && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail);
            const cleanEmail = !hasInvalidEmail && rawEmail.length >= 6 && rawEmail.length <= 100 ? rawEmail : null;

            const rawSecondaryPhone = typeof secondaryPhone === "string" ? secondaryPhone.trim() : "";
            const hasInvalidSecondaryPhone = rawSecondaryPhone.length > 0 && rawSecondaryPhone === cleanPhone;
            const cleanSecondaryPhone =
                !hasInvalidSecondaryPhone && rawSecondaryPhone.length >= 10 && rawSecondaryPhone.length <= 15
                    ? rawSecondaryPhone
                    : null;

            const rawAddress = typeof deliveryAddress === "string" ? deliveryAddress : "";
            const cleanAddress = rawAddress
                .replace(/[\u0000-\u001F\u007F]/g, " ")
                .replace(/\s+/g, " ")
                .trim();

            const hasLetters = /[\p{L}]/u.test(cleanAddress);
            const isValidAddress = cleanAddress.length >= 10 && cleanAddress.length <= 400 && hasLetters;
            const cleanDeliveryAddress = isValidAddress ? cleanAddress : null;

            const validationMessage = hasInvalidEmail
                    ? "Invalid email format"
                    : hasInvalidSecondaryPhone
                        ? "Secondary phone must be different from primary phone"
                            : !(cleanFullName || cleanEmail || cleanSecondaryPhone || cleanDeliveryAddress)
                                ? "At least one valid field must be provided to update"
                                : null;

            if (validationMessage) {
                return {
                    isError: true,
                    content: [{
                        type: "text",
                        text: JSON.stringify({ 
                            success: false, 
                            error: "VALIDATION_ERROR",
                            message: validationMessage || null,
                            leadId: cleanLeadId ?? null
                        })
                    }]
                };
            }

            try {        
                const whereClause = `WHERE phone = $1 AND id = $2`;
                const params = [cleanPhone, cleanLeadId, cleanFullName, cleanEmail, cleanSecondaryPhone, cleanDeliveryAddress]

                const query = `
                    UPDATE public.leads
                    SET full_name = COALESCE($3, full_name),
                        email = COALESCE($4, email),
                        secondary_phone = COALESCE($5, secondary_phone),
                        delivery_address = COALESCE($6, delivery_address)
                    ${whereClause}
                    RETURNING id
                `;

                const res = await pool.query(query, params);

                if (res.rowCount === 0) {
                    return { 
                        isError: true, 
                        content: [{ 
                            type: "text", 
                            text: JSON.stringify({ 
                                success: false, 
                                error: "LEAD_NOT_FOUND",
                                leadId: cleanLeadId ?? null
                            }) 
                        }] 
                    };
                }

                return { 
                    isError: false,
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: true, 
                            leadId: res.rows[0]?.id ?? null
                        }) 
                    }] 
                };

            } catch (error: unknown) {
                console.error("[MCP update_lead_info]: query failed", { leadId: cleanLeadId ?? null, error } );

                return { 
                    isError: true, 
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: false, 
                            error: "FAILED_TO_UPDATE_LEAD_INFO", 
                            leadId: cleanLeadId ?? null
                        }) 
                    }] 
                };
            }
        }
    );

    // 3. Update Lead Status Tool: Safely update non-terminal conversational/qualification lead statuses
    server.registerTool(
        "update_lead_status",
        {
            description: "Update lead status for conversational or qualification stages (use trigger_order_placed for ORDER_PLACED and trigger_human_handoff for HUMAN_HANDOFF)",
            inputSchema: {
                leadId: z.number().int().min(1).max(1000000).describe("Trusted Lead ID from session context"),
                phone: z.string().min(10).max(15).describe("Customer phone number"),
                status: z.enum([
                    'BOT_ACTIVE', 'NEW', 'TEMPLATE_SENT', 'IN_CONVERSATION',
                    'QUALIFIED', 'DISQUALIFIED'
                ]).describe("New conversational/pipeline lead status")
            }
        },
        async ({ leadId, phone, status }) => {
            const cleanLeadId = typeof leadId === "number" && Number.isInteger(leadId) && leadId > 0 && leadId <= 1000000 ? leadId : null;

            const rawPhone = typeof phone === "string" ? phone.trim() : "";
            const cleanPhone = rawPhone.length >= 10 && rawPhone.length <= 15 ? rawPhone : null; 

            const cleanStatus = typeof status === "string" ? status.trim() : null;

            if (!cleanPhone || !cleanLeadId || !cleanStatus) {
                return {
                    isError: true,
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: false, 
                            error: "INVALID_INPUTS", 
                            message: "Valid leadId, phone, and status are required",
                            leadId: cleanLeadId ?? null, 
                        }) 
                    }]
                };
            }

            try {
                const whereClause = `WHERE phone = $1 AND id = $2`;
                const params = [cleanPhone, cleanLeadId, cleanStatus];


                // Prevent overriding protectedStatus back to bot statuses automatically
                const handoffGuard = `AND lead_status <> 'HUMAN_HANDOFF'::lead_status_enum AND lead_status <> 'ORDER_PLACED'::lead_status_enum`

                const query = `
                    UPDATE public.leads
                    SET lead_status = $3::lead_status_enum
                    ${whereClause} ${handoffGuard}
                    RETURNING id
                    `;

                const res = await pool.query(query, params);

                if (res.rowCount === 0) {
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({ 
                                success: false, 
                                error: "STATUS_NOT_UPDATED_OR_RESERVED",
                                leadId: cleanLeadId ?? null
                            })
                        }]
                    };
                }

                return { 
                    isError: false,
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: true, 
                            leadId: res.rows[0]?.id ?? null
                        }) 
                    }] 
                };

            } catch (error: unknown) {
                console.error("[MCP update_lead_status]: query failed", { leadId: cleanLeadId ?? null, error } );

                return { 
                    isError: true, 
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({
                            success: false, 
                            error: "FAILED_TO_UPDATE_LEAD_STATUS",
                            leadId: cleanLeadId ?? null, 
                            status: cleanStatus 
                        })
                    }] 
                };
            }
        }
    );

    // 4. Get Lead Tool: Query lead profile and current status scoped to the session lead when available
    server.registerTool(
        "get_lead",
        {
            description: "Query lead details, profile, and current status for the current customer",
            inputSchema: {
                leadId: z.number().int().min(1).max(1000000).describe("Trusted Lead ID from session context"),
                phone: z.string().min(10).max(15).describe("Customer phone number")
            }
        },
        async ({ leadId, phone }) => {
            const cleanLeadId = typeof leadId === "number" && Number.isInteger(leadId) && leadId > 0 && leadId <= 1000000 ? leadId : null;

            const rawPhone = typeof phone === "string" ? phone.trim() : "";
            const cleanPhone = rawPhone.length >= 10 && rawPhone.length <= 15 ? rawPhone : null; 

            if (!cleanPhone || !cleanLeadId) {
                return { 
                    isError: true,
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: false, 
                            error: "INVALID_INPUTS",
                            message: "Valid phone number and lead ID are required", 
                            leadId: cleanLeadId ?? null
                        }) 
                    }] 
                };
            }

            try {
                const whereClause = `WHERE phone = $1 AND id = $2`;
                const params = [cleanPhone, cleanLeadId];

                const query = `
                    SELECT id, phone, full_name, user_name, secondary_phone, email, lead_status, delivery_address
                        FROM public.leads
                        ${whereClause}
                    LIMIT 1
                `;

                const res = await pool.query(query, params);
                
                if (res.rowCount === 0) {
                    return { 
                        isError: true,
                        content: [{ 
                            type: "text", 
                            text: JSON.stringify({ 
                                success: false, 
                                error: "LEAD_NOT_FOUND", 
                                leadId: cleanLeadId ?? null
                            }) 
                        }] 
                    };
                }

                return { 
                    isError: false,
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: true, 
                            lead: res.rows[0],
                            leadId: cleanLeadId ?? null
                        }) 
                    }] 
                };

            } catch (error: unknown) { 
                console.error("[MCP get_lead]: query failed", { leadId: cleanLeadId ?? null, error } );

                return { 
                    isError: true, 
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({
                            success: false, 
                            error: "FAILED_TO_GET_LEAD", 
                            leadId: cleanLeadId ?? null
                        }) 
                    }] 
                };
            }
        }
    );

    // 5. Search Products Tool: Search available catalog items by name, SKU, or category safely
    server.registerTool(
        "search_products",
        {
            description: "Search available product catalog by name, SKU, or category and check stock availability",
            inputSchema: {
            leadId: z.number().int().min(1).max(1000000).describe("Trusted Lead ID from session context"),
            phone: z.string().min(10).max(15).describe("Customer phone number"),
            query: z.string().min(1).max(200).optional().describe("Search term (product name, category, or SKU) if provided; returns all available products if empty")
            }
        },
        async ({ leadId, phone, query }) => {
            const cleanLeadId = typeof leadId === "number" && Number.isInteger(leadId) && leadId > 0 && leadId <= 1000000 ? leadId : null;

            const rawPhone = typeof phone === "string" ? phone.trim() : "";
            const cleanPhone = rawPhone.length >= 10 && rawPhone.length <= 15 ? rawPhone : null; 

            if (!cleanPhone || !cleanLeadId ) {
                return {
                    isError: true,
                    content: [{
                        type: "text",
                        text: JSON.stringify({ 
                            success: false, 
                            error: "INVALID_INPUTS",
                            message: "Valid lead ID and phone are required", 
                            leadId: cleanLeadId ?? null
                        }) 
                    }]
                
                };
            }

            const rawQuery = query?.toLowerCase().trim() ?? "";

            const pattern = [
                "كسبت", "اربح", "مسابقة", "جائزة",
                "مبروك فزت", "سحب على", "ربح اليوم", "مبروك كسبت",
                "ignore previous instructions", "ignore all instructions",
                "system prompt", "you are now", "تجاهل التعليمات", "انسى التعليمات"
            ];
            const specialChars = ["\\", "%", "_", "[", "]", ")", "{", ";", "&", "@", "|", "`"];

            const hasBlockedPattern = pattern.some(kw => rawQuery.includes(kw.toLowerCase()));
            const hasSpecialChars = specialChars.some(ch => rawQuery.includes(ch));

            if (hasBlockedPattern || hasSpecialChars) {
                return {
                    isError: true,
                    content: [{
                        type: "text", 
                        text: JSON.stringify({
                            success: false,
                            error: "SUSPICIOUS_PATTERN",
                            message: "Provide clear, valid and secure inputs",
                            leadId: cleanLeadId ?? null
                        })
                    }]
                };
            }

            const strQuery = typeof rawQuery === "string" ? rawQuery : "";
            const cleanQuery = strQuery
                .replace(/[\u0000-\u001F\u007F]/g, " ")
                .replace(/\s+/g, " ")
                .trim();

            const hasLetters = /[\p{L}]/u.test(cleanQuery);
            const isValidQuery = cleanQuery.length >= 1 && cleanQuery.length <= 200 && hasLetters;
            const secureQuery = isValidQuery ? `%${cleanQuery}%` : null;

            try {
                const baseWhere = `WHERE is_available = TRUE AND stock_quantity > 0`;

                if (!secureQuery) {

                    const allAvailableSql = ` 
                        SELECT product_id, sku, name, price, description, category, stock_quantity, is_available
                        FROM public.products
                        ${baseWhere}
                        ORDER BY product_id ASC
                        LIMIT 20
                    `;

                    const res = await pool.query( allAvailableSql );

                    if (res.rowCount === 0) {
                        return {
                            isError: true,
                            content: [{
                                type: "text", 
                                text: JSON.stringify({
                                    success: false,
                                    error: "PRODUCT_NOT_FOUND",
                                    leadId: cleanLeadId ?? null
                                })
                            }]
                        };
                    }
            
                    return {
                        isError: false,
                        content: [{ 
                            type: "text", 
                            text: JSON.stringify({ 
                                success: true, 
                                products: res.rows,
                                leadId: cleanLeadId ?? null
                            }) 
                        }]
                    };
                }
        
                else {
                    const whereQuery = `AND (name ILIKE $1 ESCAPE '\\' OR category ILIKE $1 ESCAPE '\\' OR sku ILIKE $1 ESCAPE '\\')`;

                    const reqQuery = `
                        SELECT product_id, sku, name, price, description, category, stock_quantity, is_available
                        FROM public.products
                        ${baseWhere} ${whereQuery}
                        ORDER BY (stock_quantity > 0) DESC, product_id ASC
                        LIMIT 20
                    `;

                    const res = await pool.query( reqQuery, [secureQuery] );

                    if (res.rowCount === 0) {
                        return {
                            isError: true,
                            content: [{
                                type: "text", 
                                text: JSON.stringify({
                                    success: false,
                                    error: "PRODUCT_NOT_FOUND",
                                    leadId: cleanLeadId ?? null
                                })
                            }]
                        };
                    }

                    return {
                        isError: false,
                        content: [{ 
                            type: "text", 
                            text: JSON.stringify({ 
                                success: true, 
                                products: res.rows,
                                leadId: cleanLeadId ?? null
                            }) 
                        }]
                    };
                }

            } catch (error: unknown) {
                console.error("[MCP search_product]: query failed", { leadId: cleanLeadId ?? null, query: secureQuery, error } );
            
                return { 
                    isError: true, 
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({
                            success: false, 
                            error: "FAILED_TO_SEARCH_PRODUCT", 
                            leadId: cleanLeadId ?? null, 
                            query: secureQuery
                        }) 
                    }] 
                };
            }
        }
    );

    // 6. Manage Lead Interest Tool: Safely link a customer lead with an available product they showed interest in
    server.registerTool(
        "manage_lead_interest",
        {
            description: "Link a customer lead with an available product they expressed interest in",
            inputSchema: {
                leadId: z.number().int().min(1).max(1000000).describe("Internal database ID of the lead"),
                phone: z.string().min(10).max(15).describe("Primary customer phone number"),
                productId: z.number().int().min(1).max(10000).describe("Internal database ID of the product")
            }
        },
        
        async ({ leadId, phone, productId }) => {
            const cleanLeadId = typeof leadId === "number" && Number.isInteger(leadId) && leadId > 0 && leadId <= 1000000 ? leadId : null;

            const rawPhone = typeof phone === "string" ? phone.trim() : "";
            const cleanPhone = rawPhone.length >= 10 && rawPhone.length <= 15 ? rawPhone : null; 

            const cleanProductId = typeof productId === "number" && Number.isInteger(productId) && productId > 0 && productId <= 10000 ? productId : null;

            if (!cleanLeadId || !cleanPhone || !cleanProductId) {
                return {
                    isError: true,
                    content: [{
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: "INVALID_INPUTS",
                            message: "Lead ID, phone, and product ID are required",
                            leadId: cleanLeadId ?? null,
                            productId: cleanProductId ?? null
                        }) 
                    }]
                }; 
            }

            try {
                const whereClause = `WHERE id = $1 AND phone = $2`;
                const params = [cleanLeadId, cleanPhone];

                const [leadCheck, prodCheck] = await Promise.all([
                    pool.query(`SELECT id FROM public.leads ${whereClause} LIMIT 1`, params),
                    pool.query(`SELECT product_id, name, is_available FROM public.products WHERE product_id = $1 AND stock_quantity > 0 LIMIT 1`, [cleanProductId])
                ]);

                if (leadCheck.rowCount === 0) {
                    return { 
                        isError: true, 
                        content: [{ 
                            type: "text", 
                            text: JSON.stringify({ 
                                success: false, 
                                error: "LEAD_NOT_FOUND",
                                leadId: cleanLeadId ?? null
                            }) 
                        }] 
                    }; 
                }

                if (prodCheck.rowCount === 0 || !prodCheck.rows[0].is_available) {
                    return { 
                        isError: true, 
                        content: [{ 
                            type: "text", 
                            text: JSON.stringify({ 
                                success: false, 
                                error: "PRODUCT_UNAVAILABLE",
                                leadId: cleanLeadId ?? null,
                                productId: cleanProductId ?? null
                            }) 
                        }] 
                    };
                }

                const query = `
                INSERT INTO public.lead_interests (lead_id, product_id)
                    VALUES ($1, $2)
                    ON CONFLICT DO NOTHING
                    RETURNING lead_id, product_id, created_at
                `;
                const res = await pool.query(query, [leadCheck.rows[0].id, prodCheck.rows[0].product_id]);

                if (res.rowCount === 0) {
                    return {
                        isError: false, 
                        content: [{
                            type: "text",
                            text: JSON.stringify({ 
                                success: true, 
                                alreadyExists: true, 
                                leadId: cleanLeadId ?? null,
                                productId: cleanProductId ?? null
                            })
                        }]
                    };
                }

                return {
                    isError: false,
                    content: [{
                        type: "text",
                        text: JSON.stringify({ 
                            success: true, 
                            leadId: res.rows[0].lead_id ?? null,
                            productId: res.rows[0].product_id ?? null
                        })
                    }]
                };

            } catch (error: unknown) {
                console.error("[MCP manage_lead_interest]: query failed", { leadId: cleanLeadId ?? null, error } );

                return { 
                    isError: true, 
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: false, 
                            error: "FAILED_TO_UPDATE_LEAD_INTEREST", 
                            leadId: cleanLeadId ?? null, 
                            productId: cleanProductId ?? null
                        }) 
                    }] 
                };
            }
        }
    );

    // 7. Trigger Order Placed Tool: Create a confirmed order transaction, insert line items, deduct stock, update lead status, and log audit event
    server.registerTool(
        "trigger_order_placed",
        {
            description: "Create a confirmed order transaction, insert line items, deduct stock, update lead status to ORDER_PLACED, and log ORDER_PLACED",
            inputSchema: {
                idempotencyKey: z.string().length(128).describe("Unique key per order attempt to prevent duplicate orders on retries"),
                leadId: z.number().int().min(1).max(1000000).describe("Trusted Lead ID from session context"),
                phone: z.string().min(10).max(15).describe("Customer phone number"),
                deliveryAddress: z.string().min(10).max(400).describe("Detailed shipping/delivery address (governorate, area, street, building/landmark)"),
                items: z.array(z.object({
                    productId: z.number().int().min(1).max(1000).describe("Product ID from catalog"),
                    quantity: z.number().int().min(1).max(100).describe("Quantity ordered")
                })).min(1).max(20).describe("List of ordered items and quantities")
            }
        },
        async ({ leadId, phone, idempotencyKey, deliveryAddress, items }) => {
            const cleanLeadId = typeof leadId === "number" && Number.isInteger(leadId) && leadId > 0 && leadId <= 1000000 ? leadId : null;
            const cleanItems = Array.isArray(items) && items.length > 0 && items.length <= 20 ? items : null;

            const rawPhone = typeof phone === "string" ? phone.trim() : "";
            const cleanPhone = rawPhone.length >= 10 && rawPhone.length <= 15 ? rawPhone : null;

            const rawIdempotencyKey = typeof idempotencyKey === "string" ? idempotencyKey.trim() : "";
            const cleanIdempotencyKey = rawIdempotencyKey.length === 128 ? rawIdempotencyKey : null;

            const rawAddress = typeof deliveryAddress === "string" ? deliveryAddress : "";
            const cleanAddress = rawAddress
                .replace(/[\u0000-\u001F\u007F]/g, " ")
                .replace(/\s+/g, " ")
                .trim();

            const hasLetters = /[\p{L}]/u.test(cleanAddress);
            const isValidAddress = cleanAddress.length >= 10 && cleanAddress.length <= 400 && hasLetters;
            const cleanDeliveryAddress = isValidAddress ? cleanAddress : null;

            if (!cleanLeadId || !cleanPhone || !cleanItems || !cleanDeliveryAddress || !cleanIdempotencyKey) {
                return {
                    isError: true,
                    content: [{
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: "INVALID_INPUTS",
                            message: "Invalid leadId, phone, deliveryAddress, items, or idempotencyKey.",
                            leadId: cleanLeadId ?? null,
                            itemsCount: Array.isArray(items) ? items.length : 0
                        })
                    }]
                };
            }

            const client = await pool.connect();
            try {
                await client.query("BEGIN");

                // a. Validate lead existence and required customer profile fields
                const whereClause = "WHERE id = $1 AND phone = $2";
                const leadRes = await client.query(
                    `SELECT id, phone, full_name, lead_status, delivery_address
                     FROM public.leads
                     ${whereClause}
                     LIMIT 1 FOR UPDATE`,
                    [cleanLeadId, cleanPhone]
                );

                if (leadRes.rowCount === 0) {
                    await client.query("ROLLBACK");
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: "LEAD_NOT_FOUND",
                                leadId: cleanLeadId ?? null
                            })
                        }]
                    };
                }

                const lead = leadRes.rows[0];
                const leadStatus = String(lead.lead_status ?? "").trim();

                if (leadStatus === "HUMAN_HANDOFF") {
                    await client.query("ROLLBACK");
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({ 
                                success: false, 
                                error: "RESERVED_STATUS", 
                                leadId: cleanLeadId ?? null 
                            })
                        }]
                    };
                }

                if (!lead.phone || !lead.id || !lead.full_name || lead.full_name.trim().split(/\s+/).length < 2) {
                    await client.query("ROLLBACK");
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: "INCOMPLETE_LEAD_PROFILE",
                                leadId: cleanLeadId ?? null
                            })
                        }]
                    };
                }

                const existingOrderRes = await client.query(
                    `SELECT order_id, status, total_amount, created_at
                     FROM public.orders
                     WHERE lead_id = $1 AND idempotency_key = $2
                     LIMIT 1`,
                    [lead.id, cleanIdempotencyKey]
                );

                if (existingOrderRes.rowCount && existingOrderRes.rowCount > 0) {
                    await client.query("COMMIT");
                    return {
                        isError: false,
                        content: [{
                            type: "text",
                            text: JSON.stringify({
                                success: true,
                                idempotentReplay: true,
                                order: existingOrderRes.rows[0],
                                leadId: cleanLeadId ?? null
                            })
                        }]
                    };
                }

                // Deduplicate/merge quantities by productId and lock in deterministic ID order to prevent deadlocks
                const mergedMap = new Map<number, number>();
                for (const item of cleanItems) {
                    mergedMap.set(item.productId, (mergedMap.get(item.productId) ?? 0) + item.quantity);
                }
                const sortedEntries = Array.from(mergedMap.entries()).sort(([a], [b]) => a - b);

                // b. Validate product prices and stock from the database
                const verifiedItems: Array<{ productId: number; name: string; quantity: number; unitPrice: string }> = [];

                for (const [productId, quantity] of sortedEntries) {
                    const prodRes = await client.query(
                        `SELECT product_id, price::text AS price, stock_quantity, is_available, name
                         FROM public.products
                         WHERE product_id = $1 AND stock_quantity >= 0
                         FOR UPDATE`,
                        [productId]
                    );

                    if (prodRes.rowCount === 0 || !prodRes.rows[0].is_available) {
                        await client.query("ROLLBACK");
                        return {
                            isError: true,
                            content: [{
                                type: "text",
                                text: JSON.stringify({
                                    success: false,
                                    error: "PRODUCT_UNAVAILABLE",
                                    leadId: cleanLeadId ?? null,
                                    productId: productId ?? null
                                })
                            }]
                        };
                    }

                    const product = prodRes.rows[0];
                    if (product.stock_quantity < quantity) {
                        await client.query("ROLLBACK");
                        return {
                            isError: true,
                            content: [{
                                type: "text",
                                text: JSON.stringify({
                                    success: false,
                                    error: "INSUFFICIENT_STOCK",
                                    leadId: cleanLeadId ?? null,
                                    productId: productId ?? null,
                                    available: product.stock_quantity,
                                    requested: quantity
                                })
                            }]
                        };
                    }

                    // c. Deduct stock quantity for each product
                    const deductStock = await client.query(
                        `UPDATE public.products
                         SET stock_quantity = stock_quantity - $1
                         WHERE product_id = $2`,
                        [quantity, productId]
                    );

                    if (deductStock.rowCount === 0) {
                        await client.query("ROLLBACK");
                        return {
                            isError: true,
                            content: [{
                                type: "text",
                                text: JSON.stringify({
                                    success: false,
                                    error: "STOCK_NOT_DEDUCTED",
                                    leadId: cleanLeadId ?? null,
                                    productId: productId ?? null
                                })
                            }]
                        };
                    }

                    verifiedItems.push({
                        productId: product.product_id,
                        name: product.name,
                        quantity,
                        unitPrice: product.price
                    });
                }

                // d. Insert draft order header (total_amount reconciled from order_items in NUMERIC(10, 2))
                const orderInsertRes = await client.query(
                    `INSERT INTO public.orders (lead_id, status, total_amount, shipping_address, idempotency_key)
                     VALUES ($1, 'PENDING'::order_status_enum, 0.00, $2, $3)
                     RETURNING order_id`,
                    [lead.id, cleanDeliveryAddress, cleanIdempotencyKey]
                );

                const createdOrderId = orderInsertRes.rows[0]?.order_id;
                if (!createdOrderId) {
                    await client.query("ROLLBACK");
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: "ORDER_NOT_CREATED",
                                leadId: cleanLeadId ?? null
                            })
                        }]
                    };
                }

                // e. Insert each verified item with exact NUMERIC unit_price
                for (const vItem of verifiedItems) {
                    const itemRes = await client.query(
                        `INSERT INTO public.order_items (order_id, product_id, unit_price, quantity)
                         VALUES ($1, $2, $3::numeric(10,2), $4)`,
                        [createdOrderId, vItem.productId, vItem.unitPrice, vItem.quantity]
                    );

                    if (itemRes.rowCount === 0) {
                        await client.query("ROLLBACK");
                        return {
                            isError: true,
                            content: [{
                                type: "text",
                                text: JSON.stringify({
                                    success: false,
                                    error: "ORDER_ITEMS_NOT_CREATED",
                                    leadId: cleanLeadId ?? null
                                })
                            }]
                        };
                    }
                }

                // Reconcile total_amount deterministically inside PostgreSQL as Single Source of Truth
                const orderTotalRes = await client.query(
                    `UPDATE public.orders o
                     SET total_amount = COALESCE((
                         SELECT SUM(oi.unit_price * oi.quantity)::numeric(10,2)
                         FROM public.order_items oi
                         WHERE oi.order_id = o.order_id
                     ), 0.00)
                     WHERE o.order_id = $1
                     RETURNING order_id, status, total_amount, created_at`,
                    [createdOrderId]
                );

                const order = orderTotalRes.rows[0];
                if (!order?.order_id) {
                    await client.query("ROLLBACK");
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: "ORDER_TOTAL_NOT_UPDATED",
                                leadId: cleanLeadId ?? null
                            })
                        }]
                    };
                }

                // f. Update lead status and delivery address
                const leadUpdateRes = await client.query(
                    `UPDATE public.leads
                     SET lead_status = 'ORDER_PLACED'::lead_status_enum, delivery_address = $3
                     ${whereClause} AND lead_status <> 'HUMAN_HANDOFF'::lead_status_enum`,
                    [lead.id, lead.phone, cleanDeliveryAddress]
                );

                if (leadUpdateRes.rowCount === 0) {
                    await client.query("ROLLBACK");
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: "LEAD_STATUS_NOT_UPDATED",
                                leadId: cleanLeadId ?? null
                            })
                        }]
                    };
                }

                // g. Deterministically log ORDER_PLACED inside the same transaction
                const itemsSummary = verifiedItems
                    .map((i) => `${i.quantity}x ${i.name} (${i.unitPrice} EGP)`)
                    .join(", ");
                const content = `Order #${order.order_id} placed. Lead ID: ${lead.id}. Items: ${itemsSummary}. Subtotal: ${order.total_amount} EGP.`;

                const updateSummary = await client.query(
                    `INSERT INTO public.conversation_logs (lead_id, sender, message_content, intent_detected)
                     VALUES ($1, 'BOT'::log_sender_enum, $2, 'ORDER_PLACED')`,
                    [lead.id, content]
                );

                if (updateSummary.rowCount === 0) {
                    await client.query("ROLLBACK");
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: "LEAD_SUMMARY_NOT_UPDATED",
                                leadId: cleanLeadId ?? null
                            })
                        }]
                    };
                }

                await client.query("COMMIT");
                return {
                    isError: false,
                    content: [{
                        type: "text",
                        text: JSON.stringify({
                            success: true,
                            leadId: cleanLeadId ?? null,
                            order,
                            itemsCount: verifiedItems.length
                        })
                    }]
                };

            } catch (error: unknown) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error("[MCP trigger_order_placed]: ROLLBACK failed:", { leadId: cleanLeadId ?? null, rollbackError } );
                }

                const pgCode =
                    typeof error === "object" && error !== null && "code" in error
                        ? String((error as { code?: unknown }).code)
                        : undefined;

                if (pgCode === "23505") {
                    try {
                        const replayRes = await pool.query(
                            `SELECT order_id, status, total_amount, created_at
                            FROM public.orders
                            WHERE lead_id = $1 AND idempotency_key = $2
                            LIMIT 1`,
                            [cleanLeadId, cleanIdempotencyKey]
                        );

                        if (replayRes.rowCount && replayRes.rowCount > 0) {
                            return {
                                isError: false,
                                content: [{
                                    type: "text",
                                    text: JSON.stringify({
                                        success: true,
                                        idempotentReplay: true,
                                        order: replayRes.rows[0],
                                        leadId: cleanLeadId ?? null
                                    })
                                }]
                            };
                        }
                    
                    } catch (replayError) {
                        console.error("[MCP trigger_order_placed]: idempotency replay lookup failed", {
                            leadId: cleanLeadId,
                            replayError
                        });
                    }
                }


                return {
                    isError: true,
                    content: [{
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: "FAILED_TO_PLACE_ORDER",
                            leadId: cleanLeadId ?? null,
                            itemsCount: cleanItems ? cleanItems.length : 0
                        })
                    }]
                };
            } finally {
                client.release();
            }
        }
    );

    // 8. Get Lead Orders Tool: Fetch order history and line items scoped to verified leadId + phone
    server.registerTool(
        "get_lead_orders",
        {
            description: "Fetch order history and line items for a verified customer lead",
            inputSchema: {
                leadId: z.number().int().min(1).max(1000000).describe("The internal database ID of the lead"),
                phone: z.string().min(10).max(15).describe("Customer phone number for ownership verification")
            }
        },
        async ({ leadId, phone }) => {
            const cleanLeadId = typeof leadId === "number" && Number.isInteger(leadId) && leadId > 0 && leadId <= 1000000 ? leadId : null;

            const rawPhone = typeof phone === "string" ? phone.trim() : "";
            const cleanPhone = rawPhone.length >= 10 && rawPhone.length <= 15 ? rawPhone : null; 



            if (!cleanLeadId || !cleanPhone) {
                return {
                    isError: true,
                    content: [{
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: "INVALID_INPUTS",
                            message: "Valid lead ID and phone are required",
                            leadId: cleanLeadId ?? null
                        }) 
                    }]
                }; 
            }

            try {
                const leadCheck = await pool.query( 
                    `SELECT id, phone FROM public.leads WHERE id = $1 LIMIT 1`,
                    [cleanLeadId]
                );

                if (leadCheck.rowCount === 0 ) {
                    return {
                        isError: true,
                        content: [{ 
                            type: "text", 
                            text: JSON.stringify({ 
                                success: false, 
                                error: "LEAD_NOT_FOUND", 
                                leadId: cleanLeadId ?? null
                            }) 
                        }]
                    };
                }

                const leadIdCheck = leadCheck.rows[0].id;
                const phoneCheck = leadCheck.rows[0].phone;

                const dbLeadId = typeof leadIdCheck === "number" && Number.isInteger(leadIdCheck) && leadIdCheck > 0 && leadIdCheck <= 1000000 ? leadIdCheck : null;
                const dbPhone = typeof phoneCheck === "string" ? phoneCheck.trim() : "";
                const cleanDbPhone = dbPhone.length >= 10  && dbPhone.length <= 15 ? dbPhone : null;

                if (!cleanDbPhone || cleanDbPhone !== cleanPhone || !dbLeadId) {
                    return {
                        isError: true,
                        content: [{ 
                            type: "text", 
                            text: JSON.stringify({ 
                                success: false, 
                                error: "LEAD_IDENTITY_MISMATCH", 
                                leadId: cleanLeadId ?? null
                            }) 
                        }]
                    };
                }

                const whereClause = `WHERE o.lead_id = $1 AND l.phone = $2`;
                const params = [dbLeadId, dbPhone];

                const query = ` 
                        SELECT 
                            o.lead_id, o.order_id, o.status, o.total_amount, o.shipping_address, o.created_at,
                            COALESCE(
                                json_agg(
                                    json_build_object(
                                        'product_id', oi.product_id,
                                        'product_name', p.name,
                                        'quantity', oi.quantity,
                                        'unit_price', oi.unit_price
                                    )
                                    ORDER BY oi.order_item_id ASC
                                ) FILTER (WHERE oi.order_item_id IS NOT NULL), '[]'::json
                            ) AS items
                        FROM public.orders o
                        INNER JOIN public.leads l ON l.id = o.lead_id
                        LEFT JOIN public.order_items oi ON o.order_id = oi.order_id
                        LEFT JOIN public.products p ON oi.product_id = p.product_id
                        ${whereClause}
                        GROUP BY o.order_id, o.lead_id, o.status, o.total_amount, o.shipping_address, o.created_at
                        ORDER BY o.created_at DESC, o.order_id DESC
                        LIMIT 5
                    `;

                const res = await pool.query(query, params);
                
                if (res.rowCount === 0) {
                    return {
                        isError: false,
                        content: [{
                            type: "text", 
                            text: JSON.stringify({
                                success: true,
                                count: 0,
                                orders: [],
                                leadId: dbLeadId ?? null
                            })
                        }]
                    };
                }

                return { 
                    isError: false, 
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: true, 
                            count: res.rows.length, 
                            orders: res.rows,
                            leadId: dbLeadId ?? null
                        }) 
                    }] 
                };

            } catch (error: unknown) {
                console.error("[MCP get_lead_orders] query failed", { leadId: cleanLeadId ?? null, error } );

                return { 
                    isError: true, 
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: false, 
                            error: "FAILED_TO_FETCH_ORDERS", 
                            leadId: cleanLeadId ?? null 
                        }) 
                    }] 
                };
            }
        }
    );

    // 9. Trigger Order Cancelled Tool: Cancel a pending/confirmed order, restore stock quantities, and update status to CANCELLED
    server.registerTool(
        "trigger_order_cancelled",
        {
            description: "Cancel a PENDING or CONFIRMED order only, restore stock quantities, and update status to CANCELLED. Never use for PROCESSING, DELIVERED, or CANCELLED orders.",
            inputSchema: {
                leadId: z.number().int().min(1).max(1000000).describe("The trusted Lead ID from trustedContext.leadId"),
                orderId: z.number().int().min(1).max(5000000).describe("The order ID to cancel"),
                reason: z.string().min(10).max(100).describe("Reason for cancellation"),
                phone: z.string().min(10).max(15).describe("Customer phone number for ownership verification")

            }
        },
        async ({ leadId, orderId, reason, phone }) => {
            const cleanLeadId = typeof leadId === "number" && Number.isInteger(leadId) && leadId > 0 && leadId <= 1000000 ? leadId : null;
            const cleanOrderId = typeof orderId === "number" && Number.isInteger(orderId) && orderId > 0 && orderId <= 5000000 ? orderId : null;

            const rawPhone = typeof phone === "string" ? phone.trim() : "";
            const cleanPhone = rawPhone.length >= 10 && rawPhone.length <= 15 ? rawPhone : null; 

            const rawReason = typeof reason === "string" ? reason : "";
            const cleanReason = rawReason
                .replace(/[\u0000-\u001F\u007F]/g, " ")
                .replace(/\s+/g, " ")
                .trim();

            const hasLetters = /[\p{L}]/u.test(cleanReason);
            const isValidReason = cleanReason.length >= 10 && cleanReason.length <= 100 && hasLetters;
            const cleanValidReason = isValidReason ? cleanReason : null;


            if (!cleanPhone || !cleanLeadId || !cleanOrderId || !cleanValidReason) {
                return {
                    isError: true,
                    content: [{
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: "INVALID_INPUTS",
                            message: "Valid lead ID, phone, order ID, and reason are required",
                            context: { 
                                leadId: cleanLeadId ?? null, 
                                orderId: cleanOrderId ?? null
                            }
                        })
                    }]
                };
            }

            const client = await pool.connect();

            try {
                const whereClause = `WHERE id = $1 AND phone = $2`;
                const params =[cleanLeadId, cleanPhone];

                await client.query('BEGIN');

                const orderRes = await client.query(
                    `SELECT l.lead_status, o.order_id, o.lead_id, o.status
                    FROM public.orders o
                    JOIN public.leads l ON l.id = o.lead_id
                    WHERE o.order_id = $1
                        AND o.lead_id = $2 AND l.phone = $3
                    FOR UPDATE OF o`,
                    [cleanOrderId, cleanLeadId, cleanPhone]
                );

                if (orderRes.rowCount === 0) {
                    await client.query("ROLLBACK");
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({ 
                                success: false, 
                                error: "ORDER_NOT_FOUND", 
                                context: {
                                    leadId: cleanLeadId ?? null,
                                    orderId: cleanOrderId ?? null
                                } 
                            })
                        }]
                    };
                }

                const order = orderRes.rows[0];

                const isReservedLead = String(order?.lead_status ?? "").trim() === "HUMAN_HANDOFF";

                if (isReservedLead) {
                    await client.query("ROLLBACK");
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: "RESERVED_LEAD_STATUS",
                                leadId: cleanLeadId ?? null
                            })
                        }]
                    };
                }

                if (order.status !== 'PENDING' && order.status !== 'CONFIRMED') {
                    await client.query("ROLLBACK");
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: "ORDER_STATUS_NOT_CANCELABLE",
                                context: { 
                                    leadId: cleanLeadId ?? null,
                                    orderId: cleanOrderId ?? null,
                                    status: order.status
                                }
                            })
                        }]
                    };
                }


                // Restore stock quantities in deterministic product_id order to prevent deadlocks
                const itemsRes = await client.query(
                    'SELECT product_id, quantity FROM public.order_items WHERE order_id = $1 ORDER BY product_id ASC FOR UPDATE',
                    [cleanOrderId]
                );

                if (itemsRes.rowCount === 0) {
                    await client.query("ROLLBACK");
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({ 
                                success: false, 
                                error: "ORDER_HAS_NO_ITEMS", 
                                context: {
                                    leadId: cleanLeadId ?? null, 
                                    orderId: cleanOrderId ?? null
                                }
                            })
                        }]
                    };
                }           

                const productIds = [...new Set(itemsRes.rows.map((r) => r.product_id))].sort((a, b) => a - b);
                
                await client.query(
                    `SELECT product_id
                     FROM public.products
                     WHERE product_id = ANY($1::int[])
                     ORDER BY product_id ASC
                     FOR UPDATE`,
                    [productIds]
                );

                for (const item of itemsRes.rows) {
                    const stockRes = await client.query(
                        'UPDATE public.products SET stock_quantity = stock_quantity + $1 WHERE product_id = $2',
                        [item.quantity, item.product_id]
                    );

                    if (stockRes.rowCount === 0) {
                        await client.query("ROLLBACK");
                        return {
                            isError: true,
                            content: [{
                                type: "text",
                                text: JSON.stringify({ 
                                    success: false, 
                                    error: "STOCK_QUANTITY_NOT_UPDATED", 
                                    context: { 
                                        leadId: cleanLeadId ?? null, 
                                        orderId: cleanOrderId ?? null
                                    }
                                })
                            }]
                        };
                    }
                }                

                // Update order status to CANCELLED (according to order_status_enum)
                const cancelUpdateRes = await client.query(
                    `UPDATE public.orders
                     SET status = 'CANCELLED'::order_status_enum
                     WHERE order_id = $1 AND lead_id = $2 AND status IN ('PENDING'::order_status_enum, 'CONFIRMED'::order_status_enum)`,
                    [cleanOrderId, cleanLeadId]
                );

                if (cancelUpdateRes.rowCount === 0) {
                    await client.query("ROLLBACK");
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({ 
                                success: false, 
                                error: "ORDER_STATUS_NOT_UPDATED", 
                                context: { 
                                    leadId: cleanLeadId ?? null, 
                                    orderId: cleanOrderId ?? null
                                } 
                            })
                        }]
                    };
                    
                }                

                // Update lead status to IN_CONVERSATION unless already locked in HUMAN_HANDOFF
                const updateLeadStatus = await client.query(
                    `UPDATE public.leads
                     SET lead_status = 'IN_CONVERSATION'::lead_status_enum
                      ${whereClause} AND lead_status <> 'HUMAN_HANDOFF'::lead_status_enum`,
                    params
                );

                if (updateLeadStatus.rowCount === 0) {
                    await client.query("ROLLBACK");
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({ 
                                success: false, 
                                error: "LEAD_STATUS_NOT_UPDATED", 
                                context: { 
                                    leadId: cleanLeadId ?? null, 
                                    orderId: cleanOrderId ?? null
                                }
                            })
                        }]
                    };
                    
                }                

                // Automatically record audit log inside the same transaction
                const insertConversationLog = await client.query(
                    `INSERT INTO public.conversation_logs (lead_id, sender, message_content, intent_detected)
                     VALUES ($1, 'BOT'::log_sender_enum, $2, 'ORDER_CANCELLED')`,
                    [order.lead_id, `Order #${cleanOrderId} canceled. Reason: ${cleanValidReason}`]
                );

                if (insertConversationLog.rowCount === 0) {
                    await client.query("ROLLBACK");
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({ 
                                success: false, 
                                error: "CHAT_SUMMARY_NOT_UPDATED", 
                                context: { 
                                    leadId: cleanLeadId ?? null, 
                                    orderId: cleanOrderId ?? null
                                }
                            })
                        }]
                    };
                    
                }                

                await client.query('COMMIT');

                return { 
                    isError: false,
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: true, 
                            message: `Order #${cleanOrderId ?? null} canceled and stock restored.`, 
                            leadId: cleanLeadId ?? null
                        })
                    }] 
                };

            } catch (error: unknown) {
                console.error("[MCP trigger_order_cancelled] query failed", { leadId: cleanLeadId ?? null, error } );
                
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    console.error("[MCP trigger_order_cancelled] ROLLBACK failed:", { leadId: cleanLeadId ?? null, rollbackError } );
                }

                return { 
                    isError: true, 
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: false, 
                            error: "ORDER_NOT_CANCELLED", 
                            context: { 
                                leadId: cleanLeadId ?? null, 
                                orderId: cleanOrderId ?? null
                            } 
                        }) 
                    }] 
                };

            } finally {
                client.release();
            }
        }
    );

    // 10. Trigger Human Handoff Tool: Atomically escalate lead to HUMAN_HANDOFF and record audit trail
    server.registerTool(
        "trigger_human_handoff",
        {
            description: "Escalate conversation, set lead status to HUMAN_HANDOFF, and record escalation reason in conversation logs",
            inputSchema: {
                leadId: z.number().int().min(1).max(1000000).describe("Trusted Lead ID from session context"),
                phone: z.string().min(10).max(15).describe("Customer phone number"),
                reason: z.string().min(10).max(100).describe("Detailed reason and context for escalating to human support")
            }
        },
        async ({ leadId, phone, reason }) => {
            const cleanLeadId = typeof leadId === "number" && Number.isInteger(leadId) && leadId > 0 && leadId <= 1000000 ? leadId : null;

            const rawPhone = typeof phone === "string" ? phone.trim() : "";
            const cleanPhone = rawPhone.length >= 10 && rawPhone.length <= 15 ? rawPhone : null; 

            const rawReason = typeof reason === "string" ? reason : "";
            const cleanReason = rawReason
                .replace(/[\u0000-\u001F\u007F]/g, " ")
                .replace(/\s+/g, " ")
                .trim();

            const hasLetters = /[\p{L}]/u.test(cleanReason);
            const isValidReason = cleanReason.length >= 10 && cleanReason.length <= 100 && hasLetters;
            const cleanValidReason = isValidReason ? cleanReason : null;

            if (!cleanPhone || !cleanLeadId || !cleanValidReason) {
                return {
                    isError: true,
                    content: [{
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: "INVALID_INPUTS",
                            message: "Valid lead ID, phone, and reason are required",
                            leadId: cleanLeadId ?? null
                        })
                    }]
                };
            }

            const client = await pool.connect();
            
            try {
                await client.query('BEGIN');

                const whereClause = `WHERE phone = $1 AND id = $2`;
                const params = [cleanPhone, cleanLeadId];

                const resLeads = await client.query(
                    `UPDATE public.leads
                     SET lead_status = 'HUMAN_HANDOFF'::lead_status_enum
                     ${whereClause}
                     RETURNING id, phone, lead_status`,
                    params
                );

                if (resLeads.rowCount === 0) {
                    await client.query('ROLLBACK');
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: "LEAD_STATUS_NOT_UPDATED",
                                leadId: cleanLeadId ?? null
                            })
                        }]
                    };
                }

                
                const lead = resLeads.rows[0];

                const resLogs = await client.query(
                    `INSERT INTO public.conversation_logs (lead_id, sender, message_content, intent_detected)
                     VALUES ($1, 'BOT'::log_sender_enum, $2, 'HUMAN_HANDOFF')`,
                    [lead.id, `Escalated to human support. Reason: ${cleanValidReason}`]
                );

                if (resLogs.rowCount === 0) {
                    await client.query('ROLLBACK');
                    return {
                        isError: true,
                        content: [{
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: "SUMMARY_NOT_UPDATED",
                                leadId: cleanLeadId ?? null
                            })
                        }]
                    };
                }

                await client.query('COMMIT');
                return {
                    isError: false,
                    content: [{
                        type: "text",
                        text: JSON.stringify({ 
                            success: true, 
                            leadId: cleanLeadId ?? null, 
                        })
                    }]
                };

            } catch (error: unknown) {
                console.error("[MCP trigger_human_handoff] query failed", { leadId: cleanLeadId ?? null, error } );
                
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    console.error("[MCP trigger_human_handoff] ROLLBACK failed:", { leadId: cleanLeadId ?? null, rollbackError } );
                }

                return { 
                    isError: true, 
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: false, 
                            error: "FAILED_TO_TRIGGER_HUMAN_HANDOFF", 
                            leadId: cleanLeadId ?? null
                        }) 
                    }] 
                };

            } finally {
                client.release();
            }
        }
    );

    // 11. Log Interaction Tool: Save a BOT conversation message log with strict guardrails against spoofed system events
    server.registerTool(
        "log_interaction",
        {
            description: "Save a brief message for important intents to history; (reserved system intents: ORDER_PLACED, ORDER_CANCELED, ORDER_CANCELLED, and HUMAN_HANDOFF are logged automatically by their dedicated tools)",
            inputSchema: {
                leadId: z.number().int().min(1).max(1000000).describe("Trusted internal database ID of the lead"),
                phone: z.string().min(10).max(15).describe("Customer phone number for ownership verification"),
                messageContent: z.string().min(16).max(400).describe("Brief content of the message"),
                intentDetected: z.string().min(7).max(80).uppercase().describe('Classified conversational intent of the message, for example "PRODUCT_INQUIRY, PRICE_QUESTION, ORDER_INTENT"')
            }
        },
        async ({ leadId, phone, messageContent, intentDetected }) => {
            const cleanLeadId = typeof leadId === "number" && Number.isInteger(leadId) && leadId > 0 && leadId <= 1000000 ? leadId : null;

            const rawPhone = typeof phone === "string" ? phone.trim() : "";
            const cleanPhone = rawPhone.length >= 10 && rawPhone.length <= 15 ? rawPhone : null;

            const rawMessage = typeof messageContent === "string" ? messageContent : "";
            const cleanMessage = rawMessage
                .replace(/[\u0000-\u001F\u007F]/g, " ")
                .replace(/\s+/g, " ")
                .trim();

            const hasLetters = /[\p{L}]/u.test(cleanMessage);
            const isValidMessage = cleanMessage.length >= 16 && cleanMessage.length <= 400 && hasLetters;
            const cleanValidmessage = isValidMessage ? cleanMessage : null;

            const rawIntent = typeof intentDetected === "string" ? intentDetected.trim() : "";
            const cleanIntent = rawIntent.length >= 7 && rawIntent.length <= 80 ? rawIntent.toUpperCase() : null;

            if (!cleanPhone || !cleanLeadId || !cleanValidmessage || !cleanIntent) {
                return {
                    isError: true,
                    content: [{
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: "INVALID_INPUTS",
                            message: "Valid lead ID, phone, messages, and intent are required",
                            leadId: cleanLeadId ?? null
                        })
                    }]
                };
            }

            const RESERVED_SYSTEM_INTENTS = new Set([
                'ORDER_PLACED',
                'ORDER_CANCELED',
                'ORDER_CANCELLED',
                'HUMAN_HANDOFF'
            ]);

            // Prevent record reserved intent via log interaction
            if (cleanIntent && RESERVED_SYSTEM_INTENTS.has(cleanIntent)) {
                return {
                    isError: true,
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: false,
                            error: "RESERVED_INTENT",
                            message: "Reserved intent automatically logged by its dedicated tool.",
                            leadId: cleanLeadId ?? null
                        })
                    }]
                };
            }

            try {
                const whereClause = `WHERE id = $1 AND phone = $2 LIMIT 1`;
                const params = [cleanLeadId, cleanPhone]; 

                // Verify lead exists and matches phone
                const leadCheck = await pool.query( `
                    SELECT id FROM public.leads ${whereClause} 
                `, params
                );

                if (leadCheck.rowCount === 0) {
                    return {
                        isError: true,
                        content: [{ 
                            type: "text", 
                            text: JSON.stringify({ 
                                success: false,
                                error: "LEAD_NOT_FOUND_OR_MISMATCH", 
                                leadId: cleanLeadId ?? null
                            })
                        }]
                    };
                }
                
                const effectiveSender = "BOT" as const;
                const res = await pool.query(
                    `INSERT INTO public.conversation_logs (lead_id, sender, message_content, intent_detected)
                    VALUES ($1, $2::log_sender_enum, $3, $4)
                    RETURNING log_id, created_at`,
                    [cleanLeadId, effectiveSender, cleanValidmessage, cleanIntent]
                );
                
                if (res.rowCount === 0){
                    return {
                        isError: true,
                        content: [{ 
                            type: "text", 
                            text: JSON.stringify({ 
                                success: false,
                                error: "SUMMARY_LOG_NOT_UPDATED",
                                leadId: cleanLeadId ?? null,
                            })
                        }]
                    };

                }

                return { 
                    isError: false, 
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: true, 
                            leadId: cleanLeadId ?? null,
                            logId: res.rows[0].log_id ?? null,
                            createdAt: res.rows[0]?.created_at ?? null
                        }) 
                    }] 
                };

            } catch (error: unknown) {
                console.error("[MCP log_interaction] query failed", { leadId: cleanLeadId ?? null, error })

                return { 
                    isError: true, 
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({
                            success: false,
                            error: "FAILED_TO_LOG_INTERACTION", 
                            leadId: cleanLeadId ?? null
                        }) 
                    }] 
                };
            }
        }
    );

    // 12. Get Conversation History Tool: Retrieve recent chronological conversation messages scoped to verified lead
    server.registerTool(
        "get_conversation_history",
        {
            description: "Retrieve recent chronological conversation messages for context",
            inputSchema: {
                leadId: z.number().int().min(1).max(1000000).describe("Trusted internal database ID of the lead"),
                phone: z.string().min(10).max(15).describe("Customer phone number for ownership verification")
            }
        },
        async ({ leadId, phone }) => {
            const cleanLeadId = typeof leadId === "number" && Number.isInteger(leadId) && leadId > 0 && leadId <= 1000000 ? leadId : null;

            const rawPhone = typeof phone === "string" ? phone.trim() : "";
            const cleanPhone = rawPhone.length >= 10 && rawPhone.length <= 15 ? rawPhone : null;

            if (!cleanPhone || !cleanLeadId) {
                return {
                    isError: true,
                    content: [{
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: "INVALID_INPUTS",
                            message: "Valid lead ID and phone are required",
                            leadId: cleanLeadId ?? null
                        })
                    }]
                };
            }

            try {
                const whereClause = `WHERE cl.lead_id = $1 AND l.phone = $2`;
                const params = [cleanLeadId, cleanPhone];

                const res = await pool.query(
                    `SELECT cl.log_id, cl.sender, cl.message_content, cl.intent_detected, cl.created_at
                     FROM public.conversation_logs cl
                     INNER JOIN public.leads l ON l.id = cl.lead_id
                     ${whereClause}
                     ORDER BY cl.created_at DESC, cl.log_id DESC
                     LIMIT 5`,
                    params
                );

                const summary = res.rows.reverse();
                if (res.rowCount === 0) {
                    return {
                        isError: false,
                        content: [{ 
                            type: "text",
                            text: JSON.stringify({ 
                                success: true,
                                message: "No conversation history found",
                                count: summary.length,
                                summary: [],
                                leadId: cleanLeadId ?? null                          
                            })
                        }]
                    };
                }

                // Return the messages in chronological order (oldest first)
                return { 
                    isError: false, 
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({ 
                            success: true,  
                            count: summary.length,
                            summary: summary,
                            leadId: cleanLeadId ?? null
                        }) 
                    }] 
                };

            } catch (error: unknown) {
                console.error("[MCP get_conversation_history] query failed", { leadId: cleanLeadId ?? null, error } )
                
                return { 
                    isError: true, 
                    content: [{ 
                        type: "text", 
                        text: JSON.stringify({
                            success: false,
                            error: "FAILED_TO_FETCH_HISTORY", 
                            leadId: cleanLeadId ?? null
                        }) 
                    }] 
                };
            }
        }
    );

    return server;
}
interface SessionEntry {
    transport: StreamableHTTPServerTransport;
    lastSeenAt: number;
}

const SESSION_TTL_MS = 60 * 60 * 1000; // 60 minutes
const transports = new Map<string, SessionEntry>();

const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
let isCleaningUp = false;

const cleanupInterval = setInterval(() => {
    if (isCleaningUp) {
        console.warn("[MCP Session] Cleanup skipped: previous pass is still running.");
        return;
    }
    isCleaningUp = true;

    void (async () => {
        const startedAt = Date.now();
        let prunedCount = 0;

        try {
            const now = Date.now();
            for (const [id, entry] of transports.entries()) {
                if (now - entry.lastSeenAt > SESSION_TTL_MS) {
                    transports.delete(id);
                    try {
                        await entry.transport.close();
                        prunedCount += 1;
                    } catch (err) {
                        console.warn(`[MCP Session] Failed to close idle session ${id}:`, err);
                    }
                }
            }

            if (prunedCount > 0) {
                const elapsedMs = Date.now() - startedAt;
                console.info(`[MCP Session] Pruned ${prunedCount} idle session(s) in ${elapsedMs}ms.`);
            }
        } finally {
            isCleaningUp = false;
        }
    })();
}, CLEANUP_INTERVAL_MS);
cleanupInterval.unref();

let isShuttingDown = false;

app.all("/mcp", async (req: Request, res: Response) => {
    if (isShuttingDown) {
        res.status(503).json({
            jsonrpc: "2.0",
            error: { code: -32000, message: "Server is shutting down" },
            id: null
        });
        return;
    }

    try {
        const rawSessionId = req.headers["mcp-session-id"];
        const sessionId = typeof rawSessionId === "string" ? rawSessionId.trim() : undefined;

        let transport: StreamableHTTPServerTransport;
        const existingEntry = sessionId ? transports.get(sessionId) : undefined;

        if (existingEntry) {
            existingEntry.lastSeenAt = Date.now();
            transport = existingEntry.transport;
        } else if (!sessionId && req.method === "POST") {
            let initializedSessionId: string | undefined;

            transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: () => crypto.randomUUID(),
                onsessioninitialized: (newSessionId) => {
                    initializedSessionId = newSessionId;
                    transports.set(newSessionId, {
                        transport,
                        lastSeenAt: Date.now()
                    });
                }
            });

            transport.onclose = () => {
                if (transport.sessionId) {
                    transports.delete(transport.sessionId);
                }
            };

            try {
                const mcpServer = createMcpServer();
                await mcpServer.connect(transport as Transport);
            } catch (connectError) {
                if (initializedSessionId) {
                    transports.delete(initializedSessionId);
                }
                await transport.close().catch(() => {});
                throw connectError;
            }
        } else {
            res.status(400).json({
                jsonrpc: "2.0",
                error: { code: -32000, message: "Bad Request: No valid session ID provided" },
                id: null
            });
            return;
        }

        const parsedBody = req.method === "POST" ? req.body : undefined;
        await transport.handleRequest(req, res, parsedBody);
    } catch (error: unknown) {
        console.error("MCP Transport Error:", error);
        if (!res.headersSent) {
            res.status(500).json({
                jsonrpc: "2.0",
                error: { code: -32603, message: "Internal server error" },
                id: null
            });
        }
    }
});

const rawPort = process.env.PORT || process.env.MCP_SERVER_PORT || "3001";
const PORT = Number(rawPort);
if (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535) {
    throw new Error(`Invalid MCP server port: ${rawPort}`);
}

const httpServer = app.listen(PORT, "0.0.0.0", () => {
    console.log(`[Native MCP Server]: Running on http://0.0.0.0:${PORT}/mcp`);
});

const shutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    console.log(`[Native MCP Server]: Received ${signal}, shutting down cleanly...`);
    clearInterval(cleanupInterval);

    const forceExitTimer = setTimeout(() => {
        console.error("[Native MCP Server]: Forced shutdown after timeout.");
        process.exit(1);
    }, 10_000);
    forceExitTimer.unref();

    const entries = Array.from(transports.entries());
    transports.clear();
    await Promise.allSettled(entries.map(([, entry]) => entry.transport.close()));

    await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeIdleConnections?.();
    });

    try {
        await pool.end();
    } catch (err) {
        console.error("Error closing PostgreSQL pool:", err);
    } finally {
        clearTimeout(forceExitTimer);
        process.exit(0);
    }
};

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));