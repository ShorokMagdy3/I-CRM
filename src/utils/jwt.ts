import jwt from 'jsonwebtoken'
import env from '../env.js'
import crypto from 'crypto'

interface payload {
    id: string
    // معرّف الجلسة (صف الـ RefreshToken) اللي الرمز ده تابع لها
    sid?: string
}
export const generateSignToken = (payload: payload) => {
    return jwt.sign(payload, env.JWT_SECRET, {
        expiresIn: env.JWT_EXPIRES_IN
    } as jwt.SignOptions)
}

export const verifySignToken = async (token: string) => {
    return jwt.verify(token, env.JWT_SECRET)
}



export const generateRefreshToken = (payload: payload) => {
    return jwt.sign({...payload, jti: crypto.randomBytes(16).toString("hex")}, env.JWT_REFRESH_SECRET, {
        expiresIn: env.JWT_REFRESH_EXPIRES_IN
    } as jwt.SignOptions)
}


export const hashToken = (token: string) => {
    return crypto.createHash('sha256').update(token).digest('hex')
}