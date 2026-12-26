// export interface errorResponse  {
//     message?: string,
//     status?: string,
//     stack?: string,
//     error?: CustomError
// } 
export interface CustomError extends Error {   
    status?: string,
    statusCode: number,
    isOperational?: boolean,
    path?: string,
    value?: string
    code?: number | string,
    cause?: unknown,
    errmsg?: string,
    errors?: object
}
