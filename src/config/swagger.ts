import type { Options } from "swagger-jsdoc";

const swaggerDefinition = {
  openapi: "3.0.3",
  info: {
    title: "I-Locale CRM API",
    version: "1.0.0",
    description:
      "Full REST API + Socket.IO real-time events for the I-Locale CRM platform. Provides authentication (magic-link & admin password), user/role management, WhatsApp chat & messaging, task management, webhooks for Meta WhatsApp Cloud API, and an AI chatbot powered by Google Gemini.",
    contact: {
      name: "I-Locale Team",
    },
  },
  servers: [
    {
      url: "http://localhost:1414",
      description: "Development server",
    },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "apiKey",
        in: "header",
        name: "Authorization",
        description:
          "Enter `Bearer <accessToken>`. The access token is returned by the login/refresh endpoints.",
      },
    },
    schemas: {
      SuccessResponse: {
        type: "object",
        properties: {
          status: { type: "string", example: "success" },
          message: { type: "string" },
          data: { type: "object" },
        },
      },
      ErrorResponse: {
        type: "object",
        properties: {
          status: { type: "string", example: "error" },
          message: { type: "string" },
        },
      },
      Department: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          name: { type: "string" },
          companyId: { type: "string", format: "uuid", nullable: true },
          headId: { type: "string", format: "uuid", nullable: true },
          createdAt: { type: "string", format: "date-time" },
          head: {
            type: "object",
            nullable: true,
            properties: {
              id: { type: "string", format: "uuid" },
              name: { type: "string", nullable: true },
              email: { type: "string", format: "email" },
            },
          },
          teams: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string", format: "uuid" },
                name: { type: "string" },
                leader: {
                  type: "object",
                  nullable: true,
                  properties: {
                    id: { type: "string", format: "uuid" },
                    name: { type: "string", nullable: true },
                    email: { type: "string", format: "email" },
                  },
                },
                _count: {
                  type: "object",
                  properties: {
                    users: { type: "integer" },
                  },
                },
              },
            },
          },
          users: {
            type: "array",
            items: { $ref: "#/components/schemas/User" },
          },
          _count: {
            type: "object",
            properties: {
              users: { type: "integer" },
              teams: { type: "integer" },
            },
          },
        },
      },
      Team: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          name: { type: "string" },
          departmentId: { type: "string", format: "uuid" },
          leaderId: { type: "string", format: "uuid", nullable: true },
          createdAt: { type: "string", format: "date-time" },
          department: {
            type: "object",
            properties: {
              id: { type: "string", format: "uuid" },
              name: { type: "string" },
            },
          },
          leader: {
            type: "object",
            nullable: true,
            properties: {
              id: { type: "string", format: "uuid" },
              name: { type: "string", nullable: true },
              email: { type: "string", format: "email" },
            },
          },
          users: {
            type: "array",
            items: { $ref: "#/components/schemas/User" },
          },
          _count: {
            type: "object",
            properties: {
              users: { type: "integer" },
            },
          },
        },
      },
      User: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          name: { type: "string", nullable: true },
          email: { type: "string", format: "email" },
          managerId: { type: "string", format: "uuid", nullable: true, description: "ID of this user's manager" },
          companyId: { type: "string", format: "uuid", nullable: true, description: "ID of this user's company" },
          departmentId: { type: "string", format: "uuid", nullable: true, description: "ID of this user's department" },
          teamId: { type: "string", format: "uuid", nullable: true, description: "ID of this user's team" },
          createdAt: { type: "string", format: "date-time" },
          role: {
            type: "object",
            nullable: true,
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              permissions: {
                type: "array",
                items: { type: "string" },
              },
            },
          },
          manager: {
            type: "object",
            nullable: true,
            properties: {
              id: { type: "string", format: "uuid" },
              name: { type: "string", nullable: true },
              email: { type: "string", format: "email" },
            },
          },
          department: {
            type: "object",
            nullable: true,
            properties: {
              id: { type: "string", format: "uuid" },
              name: { type: "string" },
            },
          },
          team: {
            type: "object",
            nullable: true,
            properties: {
              id: { type: "string", format: "uuid" },
              name: { type: "string" },
            },
          },
        },
      },
      UserOrgNode: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          name: { type: "string", nullable: true },
          email: { type: "string", format: "email" },
          managerId: { type: "string", format: "uuid", nullable: true },
          createdAt: { type: "string", format: "date-time" },
          role: {
            type: "object",
            nullable: true,
            properties: {
              id: { type: "string" },
              name: { type: "string" },
            },
          },
          manager: {
            type: "object",
            nullable: true,
            properties: {
              id: { type: "string", format: "uuid" },
              name: { type: "string", nullable: true },
              email: { type: "string", format: "email" },
            },
          },
          subordinates: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string", format: "uuid" },
                name: { type: "string", nullable: true },
                email: { type: "string", format: "email" },
                role: {
                  type: "object",
                  nullable: true,
                  properties: {
                    id: { type: "string" },
                    name: { type: "string" },
                  },
                },
              },
            },
          },
          children: {
            type: "array",
            items: { $ref: "#/components/schemas/UserOrgNode" },
            description: "Nested subordinates (org tree)",
          },
        },
      },
      Role: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          name: { type: "string" },
          permissions: {
            type: "array",
            items: { type: "string" },
          },
        },
      },
      Chat: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          userId: { type: "string" },
          customerId: { type: "string" },
          assignedTo: { type: "string", nullable: true },
          createdAt: { type: "string", format: "date-time" },
          customer: {
            type: "object",
            properties: {
              id: { type: "string" },
              phone: { type: "string" },
              name: { type: "string", nullable: true },
            },
          },
          messages: {
            type: "array",
            items: { $ref: "#/components/schemas/Message" },
          },
          unReadCount: {
            type: "integer",
            description: "Number of unread incoming messages",
          },
        },
      },
      Message: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          waMessageId: { type: "string", nullable: true },
          chatId: { type: "string" },
          createdAt: { type: "string", format: "date-time" },
          timestamp: { type: "string", format: "date-time" },
          status: {
            type: "string",
            enum: ["PENDING", "SENT", "DELIVERED", "READ", "FAILED"],
          },
          type: {
            type: "string",
            enum: ["text", "image", "video", "audio", "document", "location", "contacts", "sticker"],
          },
          senderType: {
            type: "string",
            enum: ["USER", "CUSTOMER", "SYSTEM"],
          },
          direction: {
            type: "string",
            enum: ["INCOMING", "OUTGOING"],
          },
          from: { type: "string" },
          to: { type: "string" },
          content: { type: "string", nullable: true, description: "Text body, media URL (S3/local), or lat/long for location" },
          caption: { type: "string", nullable: true },
          filesURL: {
            type: "array",
            items: { type: "string", format: "uri" },
            nullable: true,
            description: "Array of file URLs for media messages (image, video, audio, document, sticker). Empty or absent for text/location/contacts.",
            example: ["https://storage.example.com/whatsapp/image/photo.png"],
          },
          isRead: { type: "boolean" },
        },
      },
      Task: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          title: { type: "string" },
          description: { type: "string" },
          status: {
            type: "string",
            enum: ["IN_PROGRESS", "COMPLETED", "OVERDUE"],
          },
          startDate: { type: "string", format: "date-time" },
          endDate: { type: "string", format: "date-time" },
          assignedTo: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                name: { type: "string" },
                email: { type: "string" },
              },
            },
          },
        },
      },
      RefreshTokenRequest: {
        type: "object",
        required: ["refreshToken"],
        properties: {
          refreshToken: { type: "string" },
        },
      },
      PermissionsEnum: {
        type: "string",
        enum: [
          "READ_WHATSAPP",
          "READ_WRITE_WHATSAPP",
          "READ_ALL_CHATS",
          "READ_ALL_OFFICIAL_CHATS",
          "VIEW_CUSTOMER_PHONE",
          "SEND_INTERNAL_MESSAGE",
          "DELETE_CHAT",
          "ASSIGN_CHAT",
          "CREATE_ROLE",
          "READ_ROLES",
          "UPDATE_ROLE",
          "DELETE_ROLE",
          "CREATE_USER",
          "INVITE_USER",
          "READ_USERS",
          "UPDATE_USER",
          "DELETE_USER",
          "READ_ALL_TASKS",
          "CREATE_TASK",
          "UPDATE_TASK",
          "DELETE_TASK",
          "CREATE_DEPARTMENT",
          "READ_DEPARTMENTS",
          "UPDATE_DEPARTMENT",
          "DELETE_DEPARTMENT",
          "CREATE_TEAM",
          "READ_TEAMS",
          "UPDATE_TEAM",
          "DELETE_TEAM",
          "CREATE_ORG_STRUCTURE",
          "READ_ORG_STRUCTURES",
          "UPDATE_ORG_STRUCTURE",
          "DELETE_ORG_STRUCTURE",
          "RECEIVE_REQUESTS",
          "REVIEW_USERS",
          "VIEW_PROFILE_STATS",
          "MANAGE_INTEGRATIONS",
        ],
      },
      Company: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          name: { type: "string" },
          managerId: { type: "string", format: "uuid", nullable: true },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
          manager: {
            type: "object",
            nullable: true,
            properties: {
              id: { type: "string", format: "uuid" },
              name: { type: "string", nullable: true },
              email: { type: "string", format: "email" },
              jobTitle: { type: "string", nullable: true },
              profileImageUrl: { type: "string", nullable: true },
            },
          },
        },
      },
    },
  },
  security: [],
};

const options: Options = {
  definition: swaggerDefinition,
  apis: ["./src/config/swagger-routes.ts"],
};

export default options;
