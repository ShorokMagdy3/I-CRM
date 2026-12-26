/**
 * @swagger
 * tags:
 *   - name: Root
 *     description: Health-check & utility endpoints
 *   - name: Authentication
 *     description: Magic-link login, token refresh, logout
 *   - name: Admin Authentication
 *     description: Admin password login, password reset flow, user invitation
 *   - name: Roles
 *     description: CRUD operations on roles and permissions
 *   - name: Users
 *     description: User management, search, profile
 *   - name: WhatsApp Chats
 *     description: Chat creation, messaging, assignment, broadcast
 *   - name: Webhooks
 *     description: Meta WhatsApp Cloud API webhook receiver
 *   - name: Tasks
 *     description: Task CRUD and status management
 *   - name: AI Chatbot
 *     description: Google Gemini powered chatbot
 *   - name: Dashboard
 *     description: Dashboard statistics
 *   - name: Departments
 *     description: Department CRUD and manager assignment
 *   - name: Teams
 *     description: Team CRUD and leader assignment
 *   - name: Companies
 *     description: Company management for multi-tenant organizational structures
 *   - name: Organizational Structure
 *     description: Full company hierarchy tree - Company → Departments → Teams → Employees
 *   - name: Socket.IO Events
 *     description: Real-time events for chat updates, new messages, and read status
 */

// ============================================================================
// ROOT
// ============================================================================

/**
 * @swagger
 * /:
 *   get:
 *     tags: [Root]
 *     summary: Root health check
 *     responses:
 *       200:
 *         description: Server is running
 */

/**
 * @swagger
 * /api:
 *   get:
 *     tags: [Root]
 *     summary: API health check
 *     responses:
 *       200:
 *         description: API is running
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                   example: "مرحباً من واجهة البرمجة."
 */

/**
 * @swagger
 * /api/me:
 *   get:
 *     tags: [Root]
 *     summary: Get current authenticated user
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Current user returned
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/User'
 *       401:
 *         description: Not authenticated
 */

// ============================================================================
// AUTHENTICATION (Magic Link)
// ============================================================================

/**
 * @swagger
 * /api/auth/login:
 *   post:
 *     tags: [Authentication]
 *     summary: Request magic login link
 *     description: |
 *       Sends a magic login link to the user's email. The user must have been invited first.
 *       The link expires after 8 hours.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: user@example.com
 *     responses:
 *       200:
 *         description: Verification email sent
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: success
 *                 message:
 *                   type: string
 *                   example: the verfication mail sent to your email
 *       404:
 *         description: User not invited yet
 *       500:
 *         description: Failed to send email
 */

/**
 * @swagger
 * /api/users/login:
 *   post:
 *     tags: [Authentication]
 *     summary: Log in with email and password
 *     description: Available to all users, including users who accepted an invitation.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: user@example.com
 *               password:
 *                 type: string
 *                 format: password
 *     responses:
 *       200:
 *         description: Login successful; returns user, access token, and refresh token
 *       401:
 *         description: Invalid email or password
 */

/**
 * @swagger
 * /api/auth/login/{token}:
 *   get:
 *     tags: [Authentication]
 *     summary: Verify magic token (redirect)
 *     description: |
 *       Called when user clicks the magic link in email. Redirects to the frontend or Flutter app
 *       with the token as a path parameter. Detects mobile via User-Agent.
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema:
 *           type: string
 *         description: Magic token from the email link
 *     responses:
 *       302:
 *         description: Redirect to frontend/flutter app
 */

/**
 * @swagger
 * /api/auth/login/{token}:
 *   post:
 *     tags: [Authentication]
 *     summary: Exchange magic token for JWT
 *     description: |
 *       Exchange a valid magic token for an access token and refresh token.
 *       The magic token is single-use and gets cleared after exchange.
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema:
 *           type: string
 *         description: Magic token from the email link
 *     responses:
 *       200:
 *         description: Login successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: success
 *                 message:
 *                   type: string
 *                   example: the user logged in successfully
 *                 user:
 *                   $ref: '#/components/schemas/User'
 *                 token:
 *                   type: string
 *                   description: JWT access token
 *                 refreshToken:
 *                   type: string
 *                   description: Refresh token for obtaining new access tokens
 *       400:
 *         description: Invalid or expired token
 */

/**
 * @swagger
 * /api/auth/refresh:
 *   post:
 *     tags: [Authentication]
 *     summary: Refresh access token
 *     description: |
 *       Exchange a valid refresh token for a new access token and refresh token.
 *       The old refresh token is revoked. Detects suspicious token reuse.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/RefreshTokenRequest'
 *     responses:
 *       200:
 *         description: Token refreshed successfully
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         accessToken:
 *                           type: string
 *                         refreshToken:
 *                           type: string
 *       401:
 *         description: Invalid, expired, or missing refresh token
 *       403:
 *         description: Suspicious token reuse detected - all sessions revoked
 */

/**
 * @swagger
 * /api/auth/logout:
 *   post:
 *     tags: [Authentication]
 *     summary: Logout (revoke refresh token)
 *     description: Revokes the current refresh token and records logout time.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/RefreshTokenRequest'
 *     responses:
 *       200:
 *         description: Logged out successfully
 *       401:
 *         description: Not authenticated
 */

/**
 * @swagger
 * /api/auth/logout-all:
 *   post:
 *     tags: [Authentication]
 *     summary: Logout from all devices
 *     description: Revokes all refresh tokens for the current user.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Logged out from all devices
 *       401:
 *         description: Not authenticated
 */

// ============================================================================
// ADMIN AUTHENTICATION
// ============================================================================

/**
 * @swagger
 * /api/auth/admin/login:
 *   post:
 *     tags: [Admin Authentication]
 *     summary: Admin login with email and password
 *     description: Authenticates an admin/manager user with email and password.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: admin@example.com
 *               password:
 *                 type: string
 *                 format: password
 *                 minLength: 5
 *                 example: secret123
 *     responses:
 *       200:
 *         description: Login successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: success
 *                 message:
 *                   type: string
 *                   example: you logged in successfully
 *                 user:
 *                   $ref: '#/components/schemas/User'
 *                 token:
 *                   type: string
 *                 refreshToken:
 *                   type: string
 *       401:
 *         description: Not authenticated
 */

/**
 * @swagger
 * /api/users/me:
 *   patch:
 *     tags: [Users]
 *     summary: Update own profile
 *     description: |
 *       Updates the authenticated user's own profile (name only).
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *                 example: Updated Name
 *     responses:
 *       200:
 *         description: Profile updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/User'
 *       401:
 *         description: Not authenticated
 */

/**
 * @swagger
 * /api/auth/admin/create-admin:
 *   post:
 *     tags: [Admin Authentication]
 *     summary: Create a new admin user
 *     description: |
 *       Manager-only endpoint. Creates a new admin user with a password.
 *       The new admin can then log in with email/password.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, email, password, passwordConfirm]
 *             properties:
 *               name:
 *                 type: string
 *                 example: John Admin
 *               email:
 *                 type: string
 *                 format: email
 *                 example: admin@example.com
 *               password:
 *                 type: string
 *                 format: password
 *                 minLength: 5
 *                 example: secret123
 *               passwordConfirm:
 *                 type: string
 *                 format: password
 *                 example: secret123
 *     responses:
 *       201:
 *         description: Admin created successfully
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/User'
 *       400:
 *         description: Passwords don't match or user already exists
 *       401:
 *         description: Not authenticated or not a Manager
 */

/**
 * @swagger
 * /api/auth/admin/forgetPassword:
 *   post:
 *     tags: [Admin Authentication]
 *     summary: Request password reset code
 *     description: |
 *       Sends a random verification code to any registered user's email.
 *       The code expires after 10 minutes. Returns a resendCodeToken for resending.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: admin@example.com
 *     responses:
 *       200:
 *         description: Verification code sent
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: success
 *                 message:
 *                   type: string
 *                 resendCodeToken:
 *                   type: string
 *                   description: Token to use for resending the code
 *       403:
 *         description: Account is deactivated
 *       404:
 *         description: Email is not registered
 */

/**
 * @swagger
 * /api/auth/admin/resendCode:
 *   post:
 *     tags: [Admin Authentication]
 *     summary: Resend password reset code
 *     description: |
 *       Resends a new verification code using the resendCodeToken from forgetPassword.
 *       Rate-limited to 1 request per 60 seconds. Code expires after 20 minutes.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [resendCodeToken]
 *             properties:
 *               resendCodeToken:
 *                 type: string
 *                 description: Token received from forgetPassword endpoint
 *     responses:
 *       200:
 *         description: Verification code resent
 *       404:
 *         description: Invalid or expired token
 *       429:
 *         description: Rate limited - please wait before requesting again
 */

/**
 * @swagger
 * /api/auth/admin/verifyCode:
 *   post:
 *     tags: [Admin Authentication]
 *     summary: Verify password reset code
 *     description: |
 *       Verifies the 6-digit code sent to the user's email.
 *       On success, returns a verificationToken needed for the resetPassword endpoint.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [code]
 *             properties:
 *               code:
 *                 type: string
 *                 description: The verification code from the email
 *                 example: "123456"
 *     responses:
 *       200:
 *         description: Code verified successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: success
 *                 verificationToken:
 *                   type: string
 *                   description: Use this token in resetPassword endpoint
 *       400:
 *         description: Invalid or expired code
 */

/**
 * @swagger
 * /api/auth/admin/resetPassword/{token}:
 *   post:
 *     tags: [Admin Authentication]
 *     summary: Reset user password
 *     description: |
 *       Sets a new password using the verification token from verifyCode.
 *       All existing sessions (refresh tokens) are revoked after reset.
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema:
 *           type: string
 *         description: Verification token from verifyCode endpoint
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [password, passwordConfirm]
 *             properties:
 *               password:
 *                 type: string
 *                 format: password
 *                 minLength: 5
 *                 example: newSecret123
 *               passwordConfirm:
 *                 type: string
 *                 format: password
 *                 example: newSecret123
 *     responses:
 *       200:
 *         description: Password updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: success
 *                 message:
 *                   type: string
 *                   example: the password updated successfully, please login again
 *       400:
 *         description: Invalid token or passwords don't match
 */

/**
 * @swagger
 * /api/auth/admin/changePassword:
 *   post:
 *     tags: [Admin Authentication]
 *     summary: Change user password
 *     description: |
 *       Available to all authenticated users. Changes the current password after verifying the old one.
 *       All existing sessions are revoked after change.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [oldPassword, newPassword, newPasswordConfirm]
 *             properties:
 *               oldPassword:
 *                 type: string
 *                 format: password
 *                 minLength: 5
 *               newPassword:
 *                 type: string
 *                 format: password
 *                 minLength: 5
 *               newPasswordConfirm:
 *                 type: string
 *                 format: password
 *                 minLength: 5
 *     responses:
 *       200:
 *         description: Password changed successfully
 *       400:
 *         description: Passwords don't match
 *       401:
 *         description: Old password is incorrect or not authenticated
 */

/**
 * @swagger
 * /api/auth/admin/invite/roles:
 *   get:
 *     tags: [Admin Authentication]
 *     summary: List roles that the current user may assign in an invitation
 *     description: Requires INVITE_USER. Only roles with a strict subset of the caller's permissions are returned.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Assignable roles
 *
 * /api/auth/admin/invite:
 *   post:
 *     tags: [Admin Authentication]
 *     summary: Invite a new user
 *     description: |
 *       Requires INVITE_USER permission. Sends a one-time signup link that expires after 24 hours.
 *       The invitee chooses their name and password; their email and organization assignment come from the invitation.
 *       The selected role must have strictly fewer permissions than the inviter. Non-admin users can only invite to their company.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, roleId]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: jane@example.com
 *               roleId:
 *                 type: string
 *                 format: uuid
 *                 description: Role selected from GET /api/auth/admin/invite/roles
 *               companyId:
 *                 type: string
 *                 format: uuid
 *                 description: Required for admins. For other users, derived from their own company.
 *               departmentId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: Optional department belonging to the selected company
 *               teamId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: Optional team belonging to the selected department (or company if departmentId is omitted)
 *     responses:
 *       201:
 *         description: Invitation email sent
 *       400:
 *         description: User already exists or organization assignment is invalid
 *       403:
 *         description: Caller cannot assign the selected role or company
 *       404:
 *         description: Role, company, department, or team does not exist
 *
 * /api/auth/invitations/{token}:
 *   get:
 *     tags: [Authentication]
 *     summary: Get the invitation details for the signup form
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Invitation email and assigned organization and role
 *       400:
 *         description: Invitation is invalid, expired, or already accepted
 *
 * /api/auth/invitations/accept:
 *   post:
 *     tags: [Authentication]
 *     summary: Accept an invitation and create the account
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token, name, email, password, passwordConfirm]
 *             properties:
 *               token:
 *                 type: string
 *               name:
 *                 type: string
 *               email:
 *                 type: string
 *                 format: email
 *               password:
 *                 type: string
 *                 minLength: 5
 *               passwordConfirm:
 *                 type: string
 *     responses:
 *       201:
 *         description: Account created; user and access/refresh tokens returned
 *       400:
 *         description: Invitation is invalid, expired, already accepted, or email/password confirmation does not match
 */

/**
 * @swagger
 * /api/auth/admin/users:
 *   post:
 *     tags: [Admin Authentication]
 *     summary: Create a user with password and role
 *     description: |
 *       Admin endpoint. Creates a new user with a password and assigns a role by name.
 *       The user can log in immediately with the provided credentials.
 *       If no role is specified, defaults to USER.
 *       If teamId is provided, departmentId and companyId are auto-set from the team.
 *       Requires CREATE_USER permission.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, email, password, passwordConfirm, departmentId]
 *             properties:
 *               name:
 *                 type: string
 *                 example: Ahmed Ali
 *               email:
 *                 type: string
 *                 format: email
 *                 example: ahmed@example.com
 *               password:
 *                 type: string
 *                 format: password
 *                 minLength: 5
 *                 example: "12345"
 *               passwordConfirm:
 *                 type: string
 *                 format: password
 *                 minLength: 5
 *                 example: "12345"
 *               role:
 *                 type: string
 *                 description: Role name to assign (defaults to USER if omitted)
 *                 example: SALES
 *               managerId:
 *                 type: string
 *                 format: uuid
 *                 description: Optional manager to report to
 *               departmentId:
 *                 type: string
 *                 format: uuid
 *                 description: Department to assign user to (required)
 *               teamId:
 *                 type: string
 *                 format: uuid
 *                 description: Optional team to assign user to (auto-sets department and company)
 *     responses:
 *       201:
 *         description: User created successfully
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/User'
 *       400:
 *         description: Passwords don't match, email already exists, or role/manager not found
 *       401:
 *         description: Not authenticated or missing permission
 *       404:
 *         description: Role not found
 */

/**
 * @swagger
 * /api/auth/admin/users/{id}:
 *   patch:
 *     tags: [Admin Authentication]
 *     summary: Update a user's role
 *     description: |
 *       Admin endpoint. Updates a user's role by name. Business rules:
 *       - Cannot update yourself
 *       - Cannot update a MANAGER
 *       - Only MANAGER can update an ADMIN
 *       - Cannot assign the MANAGER role
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: User UUID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [role]
 *             properties:
 *               role:
 *                 type: string
 *                 description: New role name to assign
 *                 example: ADMIN
 *               departmentId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: Department to assign (or null to remove)
 *               teamId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: Team to assign (or null to remove, must belong to department)
 *     responses:
 *       200:
 *         description: User role updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/User'
 *       400:
 *         description: Cannot update MANAGER, cannot update yourself, or cannot assign MANAGER role
 *       401:
 *         description: Not authenticated or missing permission
 *       404:
 *         description: User or role not found
 */

// ============================================================================
// ROLES
// ============================================================================

/**
 * @swagger
 * /api/roles:
 *   get:
 *     tags: [Roles]
 *     summary: List all roles
 *     description: Returns all roles with their permissions. Requires READ_ROLES permission.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Roles retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/Role'
 *       401:
 *         description: Not authenticated
 */

/**
 * @swagger
 * /api/roles:
 *   post:
 *     tags: [Roles]
 *     summary: Create a new role
 *     description: |
 *       Creates a role with a name and an array of permission strings.
 *       Requires CREATE_ROLE permission.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, permissions]
 *             properties:
 *               name:
 *                 type: string
 *                 minLength: 2
 *                 example: TEAM_LEADER
 *               permissions:
 *                 type: array
 *                 items:
 *                   $ref: '#/components/schemas/PermissionsEnum'
 *                 example: ["READ_WRITE_WHATSAPP", "ASSIGN_CHAT", "READ_USERS", "UPDATE_USER", "READ_ALL_TASKS", "CREATE_TASK", "UPDATE_TASK", "READ_TEAMS", "UPDATE_TEAM"]
 *     responses:
 *       201:
 *         description: Role created successfully
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Role'
 *       401:
 *         description: Not authenticated or missing permission
 */

/**
 * @swagger
 * /api/roles/{id}:
 *   get:
 *     tags: [Roles]
 *     summary: Get role by ID
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Role UUID
 *     responses:
 *       200:
 *         description: Role retrieved
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Role'
 *       404:
 *         description: Role not found
 */

/**
 * @swagger
 * /api/roles/{id}:
 *   patch:
 *     tags: [Roles]
 *     summary: Update a role
 *     description: |
 *       Updates role name and/or permissions. Cannot update MANAGER or ADMIN roles.
 *       Requires UPDATE_ROLE permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *                 minLength: 2
 *               permissions:
 *                 type: array
 *                 items:
 *                   $ref: '#/components/schemas/PermissionsEnum'
 *     responses:
 *       200:
 *         description: Role updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Role'
 *       400:
 *         description: Cannot update MANAGER or ADMIN role
 *       404:
 *         description: Role not found
 */

/**
 * @swagger
 * /api/roles/{id}:
 *   delete:
 *     tags: [Roles]
 *     summary: Delete a role
 *     description: |
 *       Deletes a role. Cannot delete MANAGER or ADMIN roles.
 *       Requires DELETE_ROLE permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       204:
 *         description: Role deleted successfully
 *       400:
 *         description: Cannot delete MANAGER or ADMIN role
 *       404:
 *         description: Role not found
 */

// ============================================================================
// USERS
// ============================================================================

/**
 * @swagger
 * /api/users:
 *   get:
 *     tags: [Users]
 *     summary: List all users
 *     description: Returns all users with their roles (no passwords). Requires READ_USERS permission.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Users retrieved
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/User'
 *       401:
 *         description: Not authenticated or missing permission
 */

/**
 * @swagger
 * /api/users/org-chart:
 *   get:
 *     tags: [Users]
 *     summary: Organization chart tree
 *     description: |
 *       Returns all users arranged in a nested tree structure based on the
 *       `managerId` self-relation. Users without a manager appear as root nodes;
 *       each node contains a `children` array of their direct subordinates.
 *       Requires READ_USERS permission.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Org tree returned
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/UserOrgNode'
 *       401:
 *         description: Not authenticated or missing permission
 */

/**
 * @swagger
 * /api/users:
 *   post:
 *     tags: [Users]
 *     summary: Create a user directly
 *     description: |
 *       Creates a new user with a password directly (no email invitation).
 *       The user can log in immediately with the provided credentials.
 *       If teamId is provided, departmentId and companyId are auto-set from the team.
 *       If no roleId is provided, defaults to USER role.
 *       Requires CREATE_USER permission.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, email, password, passwordConfirm]
 *             properties:
 *               name:
 *                 type: string
 *                 example: Ahmed Ali
 *               email:
 *                 type: string
 *                 format: email
 *                 example: ahmed@example.com
 *               password:
 *                 type: string
 *                 minLength: 5
 *                 example: "12345"
 *               passwordConfirm:
 *                 type: string
 *                 minLength: 5
 *                 example: "12345"
 *               roleId:
 *                 type: string
 *                 format: uuid
 *                 description: Optional role ID to assign (defaults to USER)
 *               companyId:
 *                 type: string
 *                 format: uuid
 *                 description: Optional company to assign user to (auto-set from team if teamId provided)
 *               managerId:
 *                 type: string
 *                 format: uuid
 *                 description: Optional manager to report to
 *               departmentId:
 *                 type: string
 *                 format: uuid
 *                 description: Optional department to assign user to (auto-set from team if teamId provided)
 *               teamId:
 *                 type: string
 *                 format: uuid
 *                 description: Optional team to assign user to (auto-sets department and company)
 *     responses:
 *       201:
 *         description: User created successfully
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/User'
 *       400:
 *         description: Passwords don't match, email already exists, role/manager not found
 *       401:
 *         description: Not authenticated or missing permission
 */



/**
 * @swagger
 * /api/users/me/delete-request:
 *   post:
 *     tags: [Account Deletion]
 *     summary: Request deletion of own account (in-app)
 *     description: |
 *       Confirms the deletion request immediately (the caller is authenticated), disables the account,
 *       revokes all sessions and deletes push tokens. The client must log the user out on 202.
 *       Personal data is permanently deleted by an admin within 30 days.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason:
 *                 type: string
 *                 maxLength: 1000
 *     responses:
 *       202:
 *         description: Request received; account disabled and logged out everywhere
 *       401:
 *         description: Not authenticated
 *       409:
 *         description: User owns a company or is its only admin (message explains what to do)
 *
 * /api/account/delete-request:
 *   post:
 *     tags: [Account Deletion]
 *     summary: Request account deletion (public, no token)
 *     description: |
 *       Emails a confirmation link (valid 24h) to the account's email. Always returns 202,
 *       even when no account matches, so accounts cannot be discovered.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             description: email or phone is required
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *               phone:
 *                 type: string
 *               reason:
 *                 type: string
 *                 maxLength: 1000
 *     responses:
 *       202:
 *         description: Accepted
 *       400:
 *         description: Validation error
 *       429:
 *         description: Too many requests
 *
 * /api/account/delete-request/confirm:
 *   post:
 *     tags: [Account Deletion]
 *     summary: Confirm account deletion with the emailed token (public)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token]
 *             properties:
 *               token:
 *                 type: string
 *     responses:
 *       200:
 *         description: Confirmed; account disabled and sessions revoked
 *       400:
 *         description: Invalid or expired token
 *       409:
 *         description: User owns a company or is its only admin
 *
 * /api/account/delete-requests:
 *   get:
 *     tags: [Account Deletion]
 *     summary: List account deletion requests (platform ADMIN)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [PENDING_CONFIRMATION, CONFIRMED, COMPLETED, REJECTED]
 *     responses:
 *       200:
 *         description: Latest 200 requests
 *       403:
 *         description: Not a platform admin
 *
 * /api/account/delete-requests/{id}/complete:
 *   post:
 *     tags: [Account Deletion]
 *     summary: Permanently delete the user's personal data (platform ADMIN)
 *     description: Anonymizes the user (company records are kept) and marks the request COMPLETED.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Completed
 *       404:
 *         description: Request not found
 *       409:
 *         description: Request is not CONFIRMED
 *
 * /api/account/delete-requests/{id}/reject:
 *   post:
 *     tags: [Account Deletion]
 *     summary: Reject a confirmed request and re-enable the account (platform ADMIN)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Rejected
 *       404:
 *         description: Request not found
 *       409:
 *         description: Request is not CONFIRMED
 */

/**
 * @swagger
 * /api/users/me:
 *   get:
 *     tags: [Users]
 *     summary: Get current user profile
 *     description: Returns the authenticated user's full profile including role and permissions.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Current user returned
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/User'
 *       401:
 *         description: Not authenticated
 */

/**
 * @swagger
 * /api/users/name:
 *   get:
 *     tags: [Users]
 *     summary: Search users by name
 *     description: Returns all users matching the exact name. Requires READ_USERS permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: name
 *         required: true
 *         schema:
 *           type: string
 *         description: Exact name to search for
 *     responses:
 *       200:
 *         description: Matching users returned
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/User'
 *       404:
 *         description: User not found
 */

/**
 * @swagger
 * /api/users/{id}:
 *   patch:
 *     tags: [Users]
 *     summary: Update a user
 *     description: |
 *       Updates a user's name, role, and/or assignments. Business rules:
 *       - Cannot update yourself
 *       - Cannot update a MANAGER
 *       - Only MANAGER can update an ADMIN
 *       - When promoting to ADMIN (by MANAGER), password is set to '123456'
 *       - If teamId is provided, departmentId and companyId are auto-set from the team
 *       - Role change emits a Socket.IO `roleUpdated` event and sends a notification email
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: User UUID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *                 example: Updated Name
 *               roleId:
 *                 type: string
 *                 description: New role ID to assign
 *               companyId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: Company to assign (auto-set from team if teamId provided)
 *               managerId:
 *                 type: string
 *                 format: uuid
 *                 description: New manager to report to (or null to remove)
 *                 nullable: true
 *               departmentId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: Department to assign (auto-set from team if teamId provided)
 *               teamId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: Team to assign (or null to remove, auto-sets department and company)
 *     responses:
 *       200:
 *         description: User updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/User'
 *       400:
 *         description: Cannot update MANAGER, cannot update yourself, etc.
 *       404:
 *         description: User or role not found
 */

/**
 * @swagger
 * /api/users/{id}/reassign:
 *   patch:
 *     tags: [Users]
 *     summary: Reassign user's department/team
 *     description: |
 *       Updates a user's department and/or team assignment.
 *       If teamId is provided, departmentId and companyId are auto-set from the team.
 *       Requires UPDATE_USER permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: User UUID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               departmentId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: Department to assign (or null to remove)
 *               teamId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: Team to assign (or null to remove, must belong to department)
 *     responses:
 *       200:
 *         description: User reassigned successfully
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/User'
 *       400:
 *         description: Department/team not found or team does not belong to department
 *       404:
 *         description: User not found
 */

/**
 * @swagger
 * /api/users/{id}:
 *   delete:
 *     tags: [Users]
 *     summary: Delete a user
 *     description: |
 *       Deletes a user and revokes their sessions. Business rules:
 *       - Cannot delete yourself
 *       - Cannot delete a MANAGER
 *       - Only MANAGER can delete an ADMIN
 *       - Cannot delete a user with assigned chats
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       204:
 *         description: User deleted successfully
 *       400:
 *         description: Cannot delete MANAGER, user has chats, etc.
 *       404:
 *         description: User not found
 */

// ============================================================================
// WHATSAPP CHATS
// ============================================================================

/**
 * @swagger
 * /api/chats:
 *   post:
 *     tags: [WhatsApp Chats]
 *     summary: Create or get chat by customer phone
 *     description: |
 *       Finds or creates a customer by phone number, then finds or creates a chat for them.
 *       Requires READ_WRITE_WHATSAPP permission.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [phone]
 *             properties:
 *               phone:
 *                 type: string
 *                 minLength: 5
 *                 maxLength: 20
 *                 description: Customer phone number (will be normalized)
 *                 example: "+1234567890"
 *               name:
 *                 type: string
 *                 maxLength: 255
 *                 description: Customer name (optional)
 *                 example: John Customer
 *     responses:
 *       201:
 *         description: Chat created or retrieved
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Chat'
 *       401:
 *         description: Not authenticated or missing permission
 */

/**
 * @swagger
 * /api/chats:
 *   get:
 *     tags: [WhatsApp Chats]
 *     summary: List chats
 *     description: |
 *       Returns all chats. Admin users (with READ_ALL_CHATS) see all chats,
 *       regular sales users see only chats assigned to them.
 *       Chats are sorted by most recent message date and include unread counts.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Chats retrieved
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/Chat'
 *       401:
 *         description: Not authenticated or missing permission
 */

/**
 * @swagger
 * /api/chats/{chatId}/messages:
 *   get:
 *     tags: [WhatsApp Chats]
 *     summary: Get chat messages (cursor pagination)
 *     description: Returns messages for a specific chat using cursor-based pagination.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: chatId
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: cursor
 *         required: false
 *         schema:
 *           type: string
 *         description: Message ID cursor for pagination
 *     responses:
 *       200:
 *         description: Messages retrieved
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         orderedMessages:
 *                           type: array
 *                           items:
 *                             $ref: '#/components/schemas/Message'
 *                         hasNextPage:
 *                           type: boolean
 *                         nextCursor:
 *                           type: string
 *                           nullable: true
 *       401:
 *         description: Not authenticated
 */

/**
 * @swagger
 * /api/chats/{chatId}/messages:
 *   post:
 *     tags: [WhatsApp Chats]
 *     summary: Send a message to a chat
 *     description: |
 *       Sends a message to a specific chat. Supports text, image, video, audio,
 *       document, location, and contact types. Files are uploaded via multipart/form-data.
 *       Messages are processed asynchronously via BullMQ queue.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: chatId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               content:
 *                 type: string
 *                 description: Message text content
 *                 example: Hello!
 *               type:
 *                 type: string
 *                 enum: [text, image, video, audio, document, location, contacts]
 *                 default: text
 *               caption:
 *                 type: string
 *                 description: Caption for media messages
 *               lat:
 *                 type: string
 *                 description: Latitude for location messages
 *               long:
 *                 type: string
 *                 description: Longitude for location messages
 *               contacts:
 *                 type: string
 *                 description: JSON string of contact data
 *               files:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: binary
 *                 description: File attachments
 *     responses:
 *       200:
 *         description: Message queued successfully
 *       401:
 *         description: Not authenticated or missing permission
 */

/**
 * @swagger
 * /api/chats/{chatId}:
 *   delete:
 *     tags: [WhatsApp Chats]
 *     summary: Delete a chat
 *     description: Deletes a chat and all its messages. Requires DELETE_CHAT permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: chatId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       204:
 *         description: Chat deleted successfully
 *       404:
 *         description: Chat not found
 */

/**
 * @swagger
 * /api/chats/assign/{chatId}:
 *   post:
 *     tags: [WhatsApp Chats]
 *     summary: Assign a chat to a user
 *     description: Assigns a chat to a specific sales user. Requires ASSIGN_CHAT permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: chatId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [userId]
 *             properties:
 *               userId:
 *                 type: string
 *                 description: User ID to assign the chat to
 *     responses:
 *       200:
 *         description: Chat assigned successfully
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Chat'
 *       404:
 *         description: Chat not found
 */

/**
 * @swagger
 * /api/chats/name/{chatId}:
 *   post:
 *     tags: [WhatsApp Chats]
 *     summary: Rename customer in a chat
 *     description: Updates the customer name for a specific chat. Requires READ_WHATSAPP permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: chatId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name:
 *                 type: string
 *                 example: New Customer Name
 *     responses:
 *       200:
 *         description: Customer renamed successfully
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Chat'
 *       404:
 *         description: Chat not found
 */

/**
 * @swagger
 * /api/chats/broadcast:
 *   post:
 *     tags: [WhatsApp Chats]
 *     summary: Broadcast a message to all chats
 *     description: |
 *       Sends a message to all chats the user has access to.
 *       Admins broadcast to all chats, sales users broadcast to their assigned chats.
 *       Messages are queued with 300ms delay between each.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [content]
 *             properties:
 *               content:
 *                 type: string
 *                 description: Broadcast message content
 *                 example: Important announcement!
 *               type:
 *                 type: string
 *                 enum: [text, image, video, audio, document]
 *                 default: text
 *               templateId:
 *                 type: string
 *                 format: uuid
 *                 description: Approved template. Required when any chat is outside the 24-hour window.
 *               variables:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Values for the template body variables, in order
 *               headerVariable:
 *                 type: string
 *                 description: Value for a text header variable
 *               headerMediaUrl:
 *                 type: string
 *                 description: Public https link for an image, video or document header
 *               headerMediaFilename:
 *                 type: string
 *                 description: File name shown for a document header
 *               buttonVariables:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: One value per dynamic URL or copy-code button, in button order
 *     responses:
 *       200:
 *         description: Broadcast queued
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         total:
 *                           type: integer
 *                           description: Number of chats the broadcast was queued for
 *       400:
 *         description: Content is missing, or a chat is outside the 24-hour window and no templateId was given
 */

/**
 * @swagger
 * /api/customers/broadcast:
 *   post:
 *     tags: [WhatsApp Chats]
 *     summary: Broadcast a message to customers, filtered by status or ID
 *     description: Accepts the same template fields as /api/chats/broadcast.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [content]
 *             properties:
 *               content:
 *                 type: string
 *               companyId:
 *                 type: string
 *                 format: uuid
 *                 description: ADMIN only (also accepted in the query). Limits the broadcast to one company. Required for an ADMIN without a company when a template is needed.
 *               customerIds:
 *                 type: array
 *                 items:
 *                   type: string
 *               templateId:
 *                 type: string
 *                 format: uuid
 *               dryRun:
 *                 type: boolean
 *                 default: false
 *                 description: Return the counts without sending
 *     responses:
 *       200:
 *         description: Broadcast queued, or counts returned for a dry run
 *       400:
 *         description: Invalid data, or a template or companyId is needed and missing
 *       403:
 *         description: Not allowed to use another company
 *       404:
 *         description: Company not found
 */

// ============================================================================
// WEBHOOKS
// ============================================================================

/**
 * @swagger
 * /api/webhook:
 *   get:
 *     tags: [Webhooks]
 *     summary: Webhook verification handshake
 *     description: |
 *       Meta sends this GET request to verify the webhook URL during setup.
 *       Returns the hub.challenge value if the verify_token matches.
 *     parameters:
 *       - in: query
 *         name: hub.mode
 *         required: true
 *         schema:
 *           type: string
 *         description: Must be "subscribe"
 *       - in: query
 *         name: hub.verify_token
 *         required: true
 *         schema:
 *           type: string
 *         description: Verification token configured in Meta
 *       - in: query
 *         name: hub.challenge
 *         required: true
 *         schema:
 *           type: string
 *         description: Challenge value to echo back
 *     responses:
 *       200:
 *         description: Verification successful (returns challenge)
 *       403:
 *         description: Verification failed
 */

/**
 * @swagger
 * /api/webhook:
 *   post:
 *     tags: [Webhooks]
 *     summary: Receive WhatsApp messages and status updates
 *     description: |
 *       Receives incoming WhatsApp messages and delivery status updates from Meta.
 *       Messages and statuses are processed asynchronously via BullMQ queues.
 *       This endpoint is called by Meta's servers - not by your frontend.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               entry:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     changes:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           value:
 *                             type: object
 *                             properties:
 *                               contacts:
 *                                 type: array
 *                                 items:
 *                                   type: object
 *                                   properties:
 *                                     profile:
 *                                       type: object
 *                                       properties:
 *                                         name:
 *                                           type: string
 *                               messages:
 *                                 type: array
 *                                 items:
 *                                   type: object
 *                               statuses:
 *                                 type: array
 *                                 items:
 *                                   type: object
 *     responses:
 *       200:
 *         description: Webhook received
 *       400:
 *         description: Invalid webhook payload from Meta
 */

// ============================================================================
// TASKS
// ============================================================================

/**
 * @swagger
 * /api/tasks:
 *   get:
 *     tags: [Tasks]
 *     summary: List tasks
 *     description: |
 *       Returns tasks based on user permissions:
 *       - Users with READ_ALL_TASKS permission see all tasks
 *       - Other users see only tasks assigned to them
 *       Automatically checks for and updates overdue tasks before returning.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Tasks retrieved
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/Task'
 *       401:
 *         description: Not authenticated
 */

/**
 * @swagger
 * /api/tasks/{id}:
 *   get:
 *     tags: [Tasks]
 *     summary: Get task by ID
 *     description: |
 *       Returns a specific task. Admins (READ_ALL_TASKS) can see any task,
 *       regular users can only see tasks assigned to them.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Task UUID
 *     responses:
 *       200:
 *         description: Task retrieved
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Task'
 *       403:
 *         description: Task not found or not assigned to you
 */

/**
 * @swagger
 * /api/tasks:
 *   post:
 *     tags: [Tasks]
 *     summary: Create a new task
 *     description: |
 *       Creates a task and optionally assigns it to one or more users.
 *       Requires CREATE_TASK permission.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [title, description]
 *             properties:
 *               title:
 *                 type: string
 *                 minLength: 2
 *                 example: Follow up with client
 *               description:
 *                 type: string
 *                 minLength: 2
 *                 example: Call the client about the proposal
 *               assignedTo:
 *                 one:
 *                   - type: string
 *                     description: Single user ID
 *                   - type: array
 *                     items:
 *                       type: string
 *                     description: Array of user IDs
 *                 description: User ID(s) to assign the task to
 *               endDate:
 *                 type: string
 *                 format: date-time
 *                 description: Must be in the future
 *                 example: "2026-12-31T23:59:59.000Z"
 *     responses:
 *       201:
 *         description: Task created
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Task'
 *       401:
 *         description: Not authenticated or missing permission
 */

/**
 * @swagger
 * /api/tasks/{id}:
 *   patch:
 *     tags: [Tasks]
 *     summary: Update a task (except status)
 *     description: |
 *       Updates task title, description, endDate, and/or assigned users.
 *       To update the task status, use the /status/{id} endpoint instead.
 *       Requires UPDATE_TASK permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               title:
 *                 type: string
 *               description:
 *                 type: string
 *               assignedTo:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Array of user IDs (replaces all assignments)
 *               endDate:
 *                 type: string
 *                 format: date-time
 *     responses:
 *       200:
 *         description: Task updated
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Task'
 *       401:
 *         description: Not authenticated or missing permission
 */

/**
 * @swagger
 * /api/tasks/status/{id}:
 *   patch:
 *     tags: [Tasks]
 *     summary: Update task status
 *     description: |
 *       Updates the status of a task. Users can update the status of tasks
 *       they are assigned to. Admins (UPDATE_TASK) can update any task's status.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [status]
 *             properties:
 *               status:
 *                 type: string
 *                 enum: [IN_PROGRESS, COMPLETED]
 *                 description: Cannot set to OVERDUE (auto-detected by the system)
 *     responses:
 *       200:
 *         description: Task status updated
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Task'
 *       403:
 *         description: Not assigned to this task and not admin
 *       404:
 *         description: Task not found
 */

/**
 * @swagger
 * /api/tasks/{id}:
 *   delete:
 *     tags: [Tasks]
 *     summary: Delete a task
 *     description: Permanently deletes a task. Requires DELETE_TASK permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       204:
 *         description: Task deleted
 *       404:
 *         description: Task not found
 */

// ============================================================================
// AI CHATBOT
// ============================================================================

/**
 * @swagger
 * /api/chat/gemini:
 *   post:
 *     tags: [AI Chatbot]
 *     summary: Chat with AI assistant (streaming)
 *     description: |
 *       Sends messages to a Google Gemini 2.5 Flash powered chatbot.
 *       The response is streamed back as plain text.
 *       The AI is configured as a CRM assistant named "I" to help manage customers, tasks, and sales.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [messages]
 *             properties:
 *               messages:
 *                 type: array
 *                 items:
 *                   type: object
 *                   required: [role, content]
 *                   properties:
 *                     role:
 *                       type: string
 *                       enum: [user, assistant, system]
 *                     content:
 *                       type: string
 *                 example:
 *                   - role: user
 *                     content: "How do I create a new task?"
 *     responses:
 *       200:
 *         description: Streaming text response
 *         content:
 *           text/plain:
 *             schema:
 *               type: string
 */

// ============================================================================
// DASHBOARD
// ============================================================================

/**
 * @swagger
 * /api/dashboard:
 *   get:
 *     tags: [Dashboard]
 *     summary: Get permission- and scope-aware dashboard statistics
 *     description: >
 *       Returns aggregated dashboard statistics tailored to the authenticated user's
 *       role, permissions, and organizational scope (GLOBAL for ADMIN, COMPANY, DEPARTMENT,
 *       TEAM, or PERSONAL). Users linked to a company only ever see data within their company.
 *       Sections for which the user lacks permission are omitted.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: companyId
 *         schema:
 *           type: string
 *         required: false
 *         description: Optional company filter (honored for ADMIN only)
 *     responses:
 *       200:
 *         description: Dashboard stats fetched successfully
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       description: Dashboard statistics data scoped to the user
 */

// ============================================================================
// EMPLOYEE STATS & PERFORMANCE REPORTS
// ============================================================================

/**
 * @swagger
 * /api/employee-stats:
 *   get:
 *     tags: [Employee Stats]
 *     summary: Get all scoped employees statistics table with totals
 *     description: |
 *       Returns per-employee KPIs (requests, deals, win rate, deal values, customers, tasks, chats, warnings)
 *       along with aggregated totals. Defaults to employees with `RECEIVE_REQUESTS` unless `includeAll=true`.
 *       Requests are filtered by `assignedAt`; deals by `createdAt`.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date }
 *         description: Start date (YYYY-MM-DD or ISO datetime)
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date }
 *         description: End date (YYYY-MM-DD or ISO datetime)
 *       - in: query
 *         name: companyId
 *         schema: { type: string, format: uuid }
 *         description: Optional company filter (ADMIN only)
 *       - in: query
 *         name: departmentId
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: teamId
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: includeAll
 *         schema: { type: boolean, default: false }
 *       - in: query
 *         name: sortBy
 *         schema: { type: string, default: wonDeals }
 *       - in: query
 *         name: sortOrder
 *         schema: { type: string, enum: [asc, desc], default: desc }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *     responses:
 *       200:
 *         description: Employee statistics fetched successfully
 *
 * /api/employee-stats/{userId}:
 *   get:
 *     tags: [Employee Stats]
 *     summary: Get single employee KPIs and unified Requests + Deals table
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: dealStatus
 *         schema: { type: string, enum: [NEW, IN_PROGRESS, PENDING_APPROVAL, PENDING_CONFIRMATION, CONFIRMED, WON, PENDING_LOSS_APPROVAL, LOST] }
 *       - in: query
 *         name: requestStatus
 *         schema: { type: string, enum: [NEW, ASSIGNED, CLOSED] }
 *       - in: query
 *         name: stageId
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *     responses:
 *       200:
 *         description: Employee detail stats and unified request/deal records fetched successfully
 *
 * /api/employee-stats/export/excel:
 *   get:
 *     tags: [Employee Stats]
 *     summary: Export all employees statistics report as Excel (.xlsx)
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Excel file download
 *
 * /api/employee-stats/export/pdf:
 *   get:
 *     tags: [Employee Stats]
 *     summary: Export all employees statistics report as PDF (.pdf)
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: PDF file download
 *
 * /api/employee-stats/{userId}/export/excel:
 *   get:
 *     tags: [Employee Stats]
 *     summary: Export single employee statistics and records report as Excel (.xlsx)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Excel file download
 *
 * /api/employee-stats/{userId}/export/pdf:
 *   get:
 *     tags: [Employee Stats]
 *     summary: Export single employee statistics and records report as PDF (.pdf)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: PDF file download
 */

// ============================================================================
// SOCKET.IO EVENTS
// ============================================================================
//
// Swagger cannot natively render WebSocket events, so each event is
// documented as a pseudo-POST endpoint under /socketio/* so it appears
// in the Swagger UI under the "Socket.IO Events" tab.
//
// ============================================================================

/**
 * @swagger
 * /socketio/connect:
 *   post:
 *     tags: [Socket.IO Events]
 *     summary: "Connection - Socket.IO handshake"
 *     description: |
 *       **Not a REST endpoint.** This documents the Socket.IO connection handshake.
 *
 *       ```js
 *       import { io } from "socket.io-client";
 *
 *       const socket = io("http://localhost:1414", {
 *         auth: { token: "<accessToken>" }
 *       });
 *       ```
 *
 *       **Authentication:** Pass the JWT access token via `auth.token` or `query.token`.
 *
 *       **Automatic room assignment on connect:**
 *
 *       | Role / Permissions | Joined Room |
 *       |---|---|
 *       | ADMIN or MANAGER | `admins` |
 *       | READ_WHATSAPP + READ_ALL_CHATS (no READ_WRITE_WHATSAPP) | `readonly` |
 *       | All other users | `user:<userId>` |
 *
 *     responses:
 *       200:
 *         description: Connected and joined room
 */

/**
 * @swagger
 * /socketio/emits/chatOpened:
 *   post:
 *     tags: [Socket.IO Events]
 *     summary: "Client emits - chatOpened"
 *     description: |
 *       **Client to Server event.** Emit this when the user opens/views a chat.
 *       All unread incoming messages in that chat are marked as `isRead: true`.
 *
 *       ```js
 *       socket.emit("chatOpened", "chat-uuid-here");
 *       ```
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [chatId]
 *             properties:
 *               chatId:
 *                 type: string
 *                 format: uuid
 *                 description: The ID of the chat being opened
 *     responses:
 *       200:
 *         description: Chat messages marked as read
 */

/**
 * @swagger
 * /socketio/listens/newMessage:
 *   post:
 *     tags: [Socket.IO Events]
 *     summary: "Server emits - newMessage"
 *     description: |
 *       **Server to Client event.** Fired when a new incoming customer message
 *       arrives or an outgoing message is sent. Use this to update the chat
 *       list and message view in real-time.
 *
 *       ```js
 *       socket.on("newMessage", (msg) => {
 *         // Append message to open chat view
 *         // Update unread badge using msg.unReadCount
 *       });
 *       ```
 *     responses:
 *       200:
 *         description: New message payload
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/Message'
 *                 - type: object
 *                   properties:
 *                     unReadCount:
 *                       type: integer
 *                       description: Number of unread incoming messages in this chat
 *                       example: 3
 *                     createdAt:
 *                       type: string
 *                       format: date-time
 *                       example: "2026-01-01T00:00:00.000Z"
 */

/**
 * @swagger
 * /socketio/listens/chatReset:
 *   post:
 *     tags: [Socket.IO Events]
 *     summary: "Server emits - chatReset"
 *     description: |
 *       **Server to Client event.** Fired after a `chatOpened` event is
 *       processed. Use this to reset the unread badge for a chat to 0.
 *
 *       ```js
 *       socket.on("chatReset", ({ chatId }) => {
 *         updateUnreadBadge(chatId, 0);
 *       });
 *       ```
 *     responses:
 *       200:
 *         description: Read-reset notification
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 chatId:
 *                   type: string
 *                   format: uuid
 *                   description: The chat whose unread count should be reset
 */

/**
 * @swagger
 * /socketio/listens/messageStatusUpdate:
 *   post:
 *     tags: [Socket.IO Events]
 *     summary: "Server emits - messageStatusUpdate"
 *     description: |
 *       **Server to Client event.** Fired when a sent message's WhatsApp
 *       delivery status changes (SENT -> DELIVERED -> READ).
 *
 *       ```js
 *       socket.on("messageStatusUpdate", ({ chatId, messageId, waMessageId, status }) => {
 *         // Update checkmarks: sent, delivered, read (blue)
 *       });
 *       ```
 *     responses:
 *       200:
 *         description: Delivery status update
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 chatId:
 *                   type: string
 *                   format: uuid
 *                   example: "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
 *                 messageId:
 *                   type: string
 *                   format: uuid
 *                   description: Internal database message ID
 *                   example: "b2c3d4e5-f6a7-8901-bcde-f12345678901"
 *                 waMessageId:
 *                   type: string
 *                   description: WhatsApp message ID
 *                   example: "wamid.ABGMsx12345"
 *                 status:
 *                   type: string
 *                   enum: [SENT, DELIVERED, READ, FAILED]
 *                   example: "DELIVERED"
 */

/**
 * @swagger
 * /socketio/listens/messageError:
 *   post:
 *     tags: [Socket.IO Events]
 *     summary: "Server emits - messageError"
 *     description: |
 *       **Server to Client event.** Fired when an outgoing message fails
 *       to send via WhatsApp API.
 *
 *       ```js
 *       socket.on("messageError", ({ error }) => {
 *         toast.error(error);
 *       });
 *       ```
 *     responses:
 *       200:
 *         description: Error notification
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 *                   description: Error description
 *                   example: "An error occurred while sending the message"
 */

/**
 * @swagger
 * /socketio/listens/roleUpdated:
 *   post:
 *     tags: [Socket.IO Events]
 *     summary: "Server emits - roleUpdated"
 *     description: |
 *       **Server to Client event.** Fired when an admin updates your role.
 *       Reload user permissions or re-fetch profile after receiving this.
 *
 *       ```js
 *       socket.on("roleUpdated", ({ message }) => {
 *         window.location.reload();
 *       });
 *       ```
 *     responses:
 *       200:
 *         description: Role change notification
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                   example: "Your role has been updated"
 */

// ============================================================================
// DEPARTMENTS
// ============================================================================

/**
 * @swagger
 * /api/departments:
 *   get:
 *     tags: [Departments]
 *     summary: List all departments
 *     description: |
 *       Returns all departments with their head and team counts.
 *       Requires READ_DEPARTMENTS permission.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Departments retrieved
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/Department'
 *       401:
 *         description: Not authenticated or missing permission
 *
 *   post:
 *     tags: [Departments]
 *     summary: Create a department
 *     description: |
 *       Creates a new department with optional company and head assignment.
 *       If a headId is provided, that user's role upgrades to HEAD_OF_DEPARTMENT
 *       and their department/company are auto-synced.
 *       Requires CREATE_DEPARTMENT permission.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name:
 *                 type: string
 *                 description: Department name (unique)
 *                 example: Zahab w Awda
 *               companyId:
 *                 type: string
 *                 format: uuid
 *                 description: Optional company ID to assign this department to
 *               headId:
 *                 type: string
 *                 format: uuid
 *                 description: Optional user ID to assign as department head (role upgrades to HEAD_OF_DEPARTMENT)
 *     responses:
 *       201:
 *         description: Department created
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Department'
 *       400:
 *         description: Department already exists or head not found
 *       401:
 *         description: Not authenticated or missing permission
 */

/**
 * @swagger
 * /api/departments/{id}:
 *   get:
 *     tags: [Departments]
 *     summary: Get department details
 *     description: |
 *       Returns a single department with its head, teams, and users.
 *       Requires READ_DEPARTMENTS permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Department UUID
 *     responses:
 *       200:
 *         description: Department details
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Department'
 *       404:
 *         description: Department not found
 *
 *   patch:
 *     tags: [Departments]
 *     summary: Update a department
 *     description: |
 *       Updates a department's name, company, and/or head assignment.
 *       If headId is changed, the new head's role upgrades to HEAD_OF_DEPARTMENT
 *       and their department/company are auto-synced.
 *       Requires UPDATE_DEPARTMENT permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Department UUID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *                 description: New department name (unique)
 *                 example: Almounafis
 *               companyId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: Company ID to assign, or null to remove
 *               headId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: User ID to assign as head (role upgrades to HEAD_OF_DEPARTMENT), or null to remove
 *     responses:
 *       200:
 *         description: Department updated
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Department'
 *       400:
 *         description: Department name already taken or head not found
 *       404:
 *         description: Department not found
 *
 *   delete:
 *     tags: [Departments]
 *     summary: Delete a department
 *     description: |
 *       Deletes a department and its teams. Team user references are set to null.
 *       Requires DELETE_DEPARTMENT permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Department UUID
 *     responses:
 *       200:
 *         description: Department deleted
 *       400:
 *         description: Department has users or teams - cannot delete
 *       404:
 *         description: Department not found
 */

// ============================================================================
// TEAMS
// ============================================================================

/**
 * @swagger
 * /api/teams:
 *   get:
 *     tags: [Teams]
 *     summary: List all teams
 *     description: |
 *       Returns all teams with their department and leader info.
 *       Optionally filter by departmentId query parameter.
 *       Requires READ_TEAMS permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: departmentId
 *         required: false
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Filter teams by department
 *     responses:
 *       200:
 *         description: Teams retrieved
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/Team'
 *       401:
 *         description: Not authenticated or missing permission
 *
 *   post:
 *     tags: [Teams]
 *     summary: Create a team
 *     description: |
 *       Creates a new team within a department with an optional leader assignment.
 *       If a leaderId is provided, that user's role upgrades to TEAM_LEADER
 *       and their department/company are auto-synced.
 *       Team name must be unique within the department.
 *       Requires CREATE_TEAM permission.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, departmentId]
 *             properties:
 *               name:
 *                 type: string
 *                 description: Team name (unique within department)
 *                 example: فريق المبيعات
 *               departmentId:
 *                 type: string
 *                 format: uuid
 *                 description: Department UUID
 *               leaderId:
 *                 type: string
 *                 format: uuid
 *                 description: Optional user ID to assign as team leader (role upgrades to TEAM_LEADER)
 *     responses:
 *       201:
 *         description: Team created
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Team'
 *       400:
 *         description: Department not found, team name already exists in department, or leader not found
 *       401:
 *         description: Not authenticated or missing permission
 */

/**
 * @swagger
 * /api/teams/{id}:
 *   get:
 *     tags: [Teams]
 *     summary: Get team details
 *     description: |
 *       Returns a single team with its department, leader, and members.
 *       Requires READ_TEAMS permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Team UUID
 *     responses:
 *       200:
 *         description: Team details
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Team'
 *       404:
 *         description: Team not found
 *
 *   patch:
 *     tags: [Teams]
 *     summary: Update a team
 *     description: |
 *       Updates a team's name, department, and/or leader assignment.
 *       If leaderId is changed, the new leader's role upgrades to TEAM_LEADER
 *       and their department/company are auto-synced.
 *       The old leader's role reverts to USER if they are no longer leading any team.
 *       Requires UPDATE_TEAM permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Team UUID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *                 description: New team name (unique within department)
 *               departmentId:
 *                 type: string
 *                 format: uuid
 *                 description: New department UUID to move team to
 *               leaderId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: User ID to assign as leader, or null to remove
 *     responses:
 *       200:
 *         description: Team updated
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Team'
 *       400:
 *         description: Department not found, team name already taken, or leader not found
 *       404:
 *         description: Team not found
 *
 *   delete:
 *     tags: [Teams]
 *     summary: Delete a team
 *     description: |
 *       Deletes a team. Cannot delete if it has members.
 *       Requires DELETE_TEAM permission.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Team UUID
 *     responses:
 *       200:
 *         description: Team deleted
 *       400:
 *         description: Team has members - cannot delete
 *       404:
 *         description: Team not found
 */

// ============================================================================
// COMPANIES
// ============================================================================

/**
 * @swagger
 * /api/companies:
 *   get:
 *     tags: [Companies]
 *     summary: List all companies
 *     description: |
 *       Returns all companies ordered by creation date.
 *       Requires MANAGER or ADMIN role.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Companies retrieved
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/Company'
 *       401:
 *         description: Not authenticated or insufficient role
 *
 *   post:
 *     tags: [Companies]
 *     summary: Create a company
 *     description: |
 *       Creates a new company with a unique name and optional manager.
 *       ADMIN role only.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name:
 *                 type: string
 *                 description: Company name (unique)
 *                 example: I-Locale Inc.
 *               managerId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: Optional user ID to assign as company manager
 *     responses:
 *       201:
 *         description: Company created
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Company'
 *       400:
 *         description: Company name already exists
 *       401:
 *         description: Not authenticated
 */

/**
 * @swagger
 * /api/companies/{id}:
 *   get:
 *     tags: [Companies]
 *     summary: Get company details
 *     description: |
 *       Returns a single company by ID.
 *       Requires MANAGER or ADMIN role.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Company UUID
 *     responses:
 *       200:
 *         description: Company details
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Company'
 *       404:
 *         description: Company not found
 *
 *   patch:
 *     tags: [Companies]
 *     summary: Update a company
 *     description: |
 *       Updates a company name and/or manager assignment.
 *       ADMIN role only.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Company UUID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *                 description: New company name (unique)
 *               managerId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: User ID to assign as manager, or null to remove
 *     responses:
 *       200:
 *         description: Company updated
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/Company'
 *       400:
 *         description: Company name already exists or manager not found
 *       404:
 *         description: Company not found
 *
 *   delete:
 *     tags: [Companies]
 *     summary: Delete a company
 *     description: |
 *       Deletes a company and its departments & teams (cascade).
 *       ADMIN role only.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Company UUID
 *     responses:
 *       200:
 *         description: Company deleted
 *       400:
 *         description: Company has departments - cannot delete
 *       404:
 *         description: Company not found
 */

// ============================================================================
// ORGANIZATIONAL STRUCTURE
// ============================================================================

/**
 * @swagger
 * /api/organizational-structure:
 *   get:
 *     tags: [Organizational Structure]
 *     summary: Get full organization hierarchy tree (Admin & Manager)
 *     description: |
 *       Returns the organizational hierarchy tree starting from the authenticated user (Admin or Manager).
 *       User → Companies → Departments → Teams → Members.
 *       Includes department/team statistics, head and team leader profiles, unassigned members, and availability status.
 *       Admins can view all companies or filter by ?companyId=..., while Managers automatically view their own company.
 *       Requires READ_ORG_STRUCTURES permission.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Organization hierarchy retrieved
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           id:
 *                             type: string
 *                             format: uuid
 *                           name:
 *                             type: string
 *                           managerId:
 *                             type: string
 *                             format: uuid
 *                             nullable: true
 *                           createdAt:
 *                             type: string
 *                             format: date-time
 *                           updatedAt:
 *                             type: string
 *                             format: date-time
 *                           manager:
 *                             type: object
 *                             nullable: true
 *                             properties:
 *                               id: { type: string, format: uuid }
 *                               name: { type: string, nullable: true }
 *                               email: { type: string, format: email }
 *                               jobTitle: { type: string, nullable: true }
 *                               profileImageUrl: { type: string, nullable: true }
 *                           departments:
 *                             type: array
 *                             items:
 *                               type: object
 *                               properties:
 *                                 id: { type: string, format: uuid }
 *                                 name: { type: string }
 *                                 companyId: { type: string, format: uuid, nullable: true }
 *                                 headId: { type: string, format: uuid, nullable: true }
 *                                 createdAt: { type: string, format: date-time }
 *                                 head:
 *                                   type: object
 *                                   nullable: true
 *                                   properties:
 *                                     id: { type: string, format: uuid }
 *                                     name: { type: string, nullable: true }
 *                                     email: { type: string, format: email }
 *                                     jobTitle: { type: string, nullable: true }
 *                                     profileImageUrl: { type: string, nullable: true }
 *                                 teams:
 *                                   type: array
 *                                   items:
 *                                     type: object
 *                                     properties:
 *                                       id: { type: string, format: uuid }
 *                                       name: { type: string }
 *                                       departmentId: { type: string, format: uuid }
 *                                       leaderId: { type: string, format: uuid, nullable: true }
 *                                       createdAt: { type: string, format: date-time }
 *                                       leader:
 *                                         type: object
 *                                         nullable: true
 *                                         properties:
 *                                           id: { type: string, format: uuid }
 *                                           name: { type: string, nullable: true }
 *                                           email: { type: string, format: email }
 *                                           jobTitle: { type: string, nullable: true }
 *                                           profileImageUrl: { type: string, nullable: true }
 *                                       users:
 *                                         type: array
 *                                         items:
 *                                           type: object
 *                                           properties:
 *                                             id: { type: string, format: uuid }
 *                                             name: { type: string, nullable: true }
 *                                             email: { type: string, format: email }
 *                                             jobTitle: { type: string, nullable: true }
 *                                             profileImageUrl: { type: string, nullable: true }
 *                                 _count:
 *                                   type: object
 *                                   properties:
 *                                     users: { type: integer }
 *                                     teams: { type: integer }
 *       401:
 *         description: Not authenticated or not an ADMIN
 */

// ============================================================================
// GROUPS & GROUP MESSAGING
// ============================================================================

/**
 * @swagger
 * /api/groups:
 *   get:
 *     tags: [Groups]
 *     summary: List groups available to the current user
 *     description: Members see their groups. READ_ALL_GROUPS sees all groups in the user's company; global users see all companies.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Groups retrieved
 *   post:
 *     tags: [Groups]
 *     summary: Create a custom group
 *     description: Requires CREATE_GROUP. The creator becomes an ADMIN; provided members become MEMBERs. Global users must supply companyId.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name:
 *                 type: string
 *               description:
 *                 type: string
 *               companyId:
 *                 type: string
 *                 format: uuid
 *               memberIds:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: uuid
 *     responses:
 *       201:
 *         description: Group created
 *       403:
 *         description: Missing permission or cross-company members
 *
 * /api/groups/{groupId}:
 *   get:
 *     tags: [Groups]
 *     summary: Get group details and members
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: groupId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Group details
 *       404:
 *         description: Group not found in the user's company scope
 *   patch:
 *     tags: [Groups]
 *     summary: Update group name or description
 *     description: Requires group ADMIN membership or UPDATE_GROUP.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: groupId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               description:
 *                 type: string
 *                 nullable: true
 *     responses:
 *       200:
 *         description: Group updated
 *   delete:
 *     tags: [Groups]
 *     summary: Delete a custom group
 *     description: Requires group ADMIN membership or DELETE_GROUP. Default team groups cannot be deleted.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: groupId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Group deleted
 *       400:
 *         description: Default groups cannot be deleted
 *
 * /api/groups/{groupId}/members:
 *   get:
 *     tags: [Groups]
 *     summary: List group members
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: groupId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Group members retrieved
 *   post:
 *     tags: [Groups]
 *     summary: Add a same-company group member
 *     description: Requires group ADMIN membership or UPDATE_GROUP.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: groupId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [userId]
 *             properties:
 *               userId:
 *                 type: string
 *                 format: uuid
 *     responses:
 *       200:
 *         description: Member added
 *       403:
 *         description: User belongs to another company
 *       409:
 *         description: User is already a group member
 *
 * /api/groups/{groupId}/members/{userId}:
 *   delete:
 *     tags: [Groups]
 *     summary: Remove a group member
 *     description: Requires group ADMIN membership or UPDATE_GROUP. The last group ADMIN cannot be removed.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: groupId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Member removed
 *
 * /api/groups/{groupId}/members/{userId}/role:
 *   patch:
 *     tags: [Groups]
 *     summary: Promote or demote a group member
 *     description: Requires group ADMIN membership or UPDATE_GROUP.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: groupId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [role]
 *             properties:
 *               role:
 *                 type: string
 *                 enum: [ADMIN, MEMBER]
 *     responses:
 *       200:
 *         description: Member role updated
 *
 * /api/groups/{groupId}/messages:
 *   get:
 *     tags: [Group Messaging]
 *     summary: List group messages with cursor pagination
 *     description: Members only. Messages are returned oldest-to-newest within each page. Includes replyTo, per-recipient receipts for the sender, the caller's own receipt, and aggregate SENT/DELIVERED/READ status. Aggregate DELIVERED requires all recipients to receive the message; aggregate READ requires all recipients to read it. Deleted messages are redacted for members but retain their original content and deleter identity for group admins.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: groupId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *           maximum: 100
 *     responses:
 *       200:
 *         description: Messages include reply target, per-member receipt details for the sender, aggregate status, and next cursor
 *   post:
 *     tags: [Group Messaging]
 *     summary: Send a group message
 *     description: Members only. mentionedUserIds must contain members of the group; each mention receives a notification. Optional replyToId must reference a message in this group.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: groupId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [content]
 *             properties:
 *               content:
 *                 type: string
 *                 maxLength: 5000
 *               mentionedUserIds:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: uuid
 *               replyToId:
 *                 type: string
 *                 format: uuid
 *                 description: Optional message ID in the same group to reply to
 *     responses:
 *       201:
 *         description: Message created with per-recipient SENT receipts and delivered to members over the groupMessage Socket.IO event
 *       400:
 *         description: Mentioned users are not group members
 *
 * /api/groups/{groupId}/messages/{messageId}/receipt:
 *   patch:
 *     tags: [Group Messaging]
 *     summary: Acknowledge message delivery or reading
 *     description: The recipient calls this endpoint after the message is delivered to their client or read. Status only moves forward. Emits groupMessageStatusUpdated to the sender and recipient. Aggregate DELIVERED means all recipients received it; aggregate READ means all recipients read it.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: groupId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: path
 *         name: messageId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [status]
 *             properties:
 *               status:
 *                 type: string
 *                 enum: [DELIVERED, READ]
 *     responses:
 *       200:
 *         description: Per-recipient and aggregate receipt status
 *       403:
 *         description: Caller is not a group member
 *       404:
 *         description: Message receipt not found
 *
 * /api/groups/{groupId}/messages/{messageId}:
 *   delete:
 *     tags: [Group Messaging]
 *     summary: Soft-delete a group message
 *     description: Authors may delete their own messages within 30 minutes. Group admins or users with DELETE_GROUP may moderate any message. Members receive a tombstone without the original content; group admins receive the original content and deleter identity. The groupMessageDeleted Socket.IO event carries the same role-specific message view.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: groupId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: path
 *         name: messageId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Message marked deleted and broadcast to group members
 *       403:
 *         description: Not allowed to delete this message or deletion window expired
 */
/**
 * @swagger
 * /api/deals/{id}/notes:
 *   post:
 *     tags: [Notes]
 *     summary: Add a note with optional attachments to a deal
 *     description: Also accepts application/json when no files are sent.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               content:
 *                 type: string
 *                 description: Optional when at least one file is attached
 *               visibility:
 *                 type: string
 *                 enum: [PRIVATE, SHARED]
 *               isPinned:
 *                 type: boolean
 *               files:
 *                 type: array
 *                 maxItems: 10
 *                 description: Images, videos, voice or documents (20MB each). Audio is converted to OGG.
 *                 items:
 *                   type: string
 *                   format: binary
 *     responses:
 *       201:
 *         description: The note, including its attachments
 *       400:
 *         description: Empty note, or an unsupported or oversized file
 *       403:
 *         description: Not allowed
 *
 * /api/customers/{id}/notes:
 *   post:
 *     tags: [Notes]
 *     summary: Add a note with optional attachments to a customer
 *     description: Also accepts application/json when no files are sent.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               content:
 *                 type: string
 *                 description: Optional when at least one file is attached
 *               visibility:
 *                 type: string
 *                 enum: [PRIVATE, SHARED]
 *               isPinned:
 *                 type: boolean
 *               files:
 *                 type: array
 *                 maxItems: 10
 *                 description: Images, videos, voice or documents (20MB each). Audio is converted to OGG.
 *                 items:
 *                   type: string
 *                   format: binary
 *     responses:
 *       201:
 *         description: The note, including its attachments
 *       400:
 *         description: Empty note, or an unsupported or oversized file
 *       403:
 *         description: Not allowed
 *
 * /api/notes/{id}:
 *   patch:
 *     tags: [Notes]
 *     summary: Edit a note and add or remove attachments
 *     description: Also accepts application/json when no files are sent.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               content:
 *                 type: string
 *                 description: Optional when at least one file is attached
 *               visibility:
 *                 type: string
 *                 enum: [PRIVATE, SHARED]
 *               isPinned:
 *                 type: boolean
 *               files:
 *                 type: array
 *                 maxItems: 10
 *                 description: Images, videos, voice or documents (20MB each). Audio is converted to OGG.
 *                 items:
 *                   type: string
 *                   format: binary
 *               removeAttachmentIds:
 *                 type: string
 *                 description: Comma-separated attachment IDs to remove (an array in JSON)
 *     responses:
 *       200:
 *         description: The note, including its attachments
 *       400:
 *         description: Empty note, or an unsupported or oversized file
 *       403:
 *         description: Not allowed
 */
