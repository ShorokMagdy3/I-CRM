import type { Request, Response, NextFunction } from "express";
import { ZodError } from "zod";
import type { CustomError } from "../types/errorResponse.js";
import { AppError } from "../utils/appError.js";
import { isNetworkError, NO_INTERNET_MESSAGE } from "../utils/networkError.js";
import env from "../env.js";

const handleJwtError = () =>
  new AppError("رمز غير صالح، يرجى تسجيل الدخول مرة أخرى", 401);
const handleExpiredJWT = () => {
  return new AppError("انتهت صلاحية الرمز، يرجى تسجيل الدخول مرة أخرى", 401);
};
const handleNetworkError = () => new AppError(NO_INTERNET_MESSAGE, 503);

const sendErrorDev = (err: CustomError, res: Response) => {
  res.status(err.statusCode);
  res.json({
    status: err.status,
    message: err.message,
    error: err,
    stack: err.stack,
  });
};
const sendErrorProd = (err: CustomError, res: Response) => {
  if (err.isOperational) {
    // trust the error: send the message
    res.status(err.statusCode).json({
      status: err.status,
      message: err.message,
    });
  } else {
    // programming or unknown error: dont tell the client with the error
    console.error(err);
    res.status(500).json({
      status: "error",
      message: "حدث خطأ غير متوقع",
    });
  }
};
const errorHandler = (
  err: CustomError,
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  err.statusCode =
    err.statusCode && err.statusCode !== 200 ? err.statusCode : 500;
  err.status = err.status || "error";

  if (err instanceof ZodError) {
    const first = err.issues?.[0];
    const path = Array.isArray(first?.path) ? first.path.join(".") : first?.path ?? "";
    const msg = first?.message ?? "بيانات غير صالحة";
    err = new AppError(path ? `${path}: ${msg}` : msg, 400);
  }
  if (err.name === "JsonWebTokenError") err = handleJwtError();
  if (err.name === "TokenExpiredError") err = handleExpiredJWT();
  if (isNetworkError(err)) err = handleNetworkError();

  if (env.NODE_ENV === "production") {
    sendErrorProd(err, res);
  } else {
    sendErrorDev(err, res);
  }
};

export default errorHandler;
