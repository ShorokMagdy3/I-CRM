import bcrypt from 'bcrypt'
export const hashPassword = async (pass: string) => {
    const hash = await bcrypt.hash(pass, 10)
    return hash
}

export const comparePassword = async (pass1: string, pass2: string) => {
    const valid = await bcrypt.compare(pass1, pass2)
    return valid
}