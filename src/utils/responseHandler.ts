import type { Response } from "express";
import type { CustomError } from "../types/errorResponse.js";

export const successResponse = (res: Response, statusCode = 200, message = 'success', data?: any) => {
    res.status(statusCode).json({
        success: true,
        message,
        data
    });
};

export const errorResponse = (res: Response, statusCode = 500, error: CustomError | string) => {
    res.status(statusCode).json({
        success: false,
        error
    });
};
