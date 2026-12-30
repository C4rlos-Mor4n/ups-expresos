import { Controller, Post, Get, Patch, Body, HttpCode } from "@nestjs/common";
import {
  ApiTags,
  ApiOperation,
  ApiOkResponse,
  ApiCreatedResponse,
  ApiBearerAuth,
  ApiTooManyRequestsResponse,
  ApiBadRequestResponse,
  ApiUnauthorizedResponse,
} from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { AuthService } from "./auth.service";
import { RateLimit } from "../../common/decorators/rate-limit.decorator";
import { Public } from "../../common/decorators/public.decorator";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { RequestCodeDto } from "./dto/request-code.dto";
import { VerifyCodeDto } from "./dto/verify-code.dto";
import { RefreshTokenDto } from "./dto/refresh-token.dto";
import { LogoutDto } from "./dto/logout.dto";
import { UpdateMeDto } from "./dto/update-me.dto";
import { AuthTokensDto, AuthUserDto } from "./dto/auth-response.dto";
import {
  LogoutResponseDto,
  RequestCodeResponseDto,
} from "./dto/auth-message-response.dto";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

@ApiTags("Auth")
@Controller("auth")
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  // Por IP es holgado (todo el campus sale por la misma); por correo es estricto: evita el bombardeo de
  // un buzón y que pedir códigos nuevos reinicie los intentos del OTP sin límite.
  @Public()
  @Throttle({ default: { limit: 120, ttl: MINUTE } })
  @RateLimit(
    { by: "ip", limit: 2000, ttl: HOUR },
    { by: "email", limit: 3, ttl: MINUTE },
    { by: "email", limit: 12, ttl: HOUR },
  )
  @Post("request-code")
  @ApiOperation({ summary: "Request an OTP verification code" })
  @ApiCreatedResponse({
    type: RequestCodeResponseDto,
    description: "Verification code sent",
  })
  @ApiBadRequestResponse({
    description: "Invalid email format or email domain not allowed",
  })
  @ApiTooManyRequestsResponse({
    description: "Too many requests. Try again later.",
  })
  requestCode(
    @Body() dto: RequestCodeDto,
  ): Promise<{ message: string; devCode?: string }> {
    return this.authService.requestCode(dto);
  }

  @Public()
  @Throttle({ default: { limit: 120, ttl: MINUTE } })
  @RateLimit(
    { by: "email-ip", limit: 5, ttl: MINUTE },
    { by: "email", limit: 60, ttl: HOUR },
  )
  @Post("verify-code")
  @ApiOperation({ summary: "Verify OTP and obtain access/refresh tokens" })
  @ApiCreatedResponse({
    type: AuthTokensDto,
    description: "Tokens generated successfully",
  })
  @ApiBadRequestResponse({ description: "Invalid email or code format" })
  @ApiUnauthorizedResponse({ description: "Invalid or expired code" })
  @ApiTooManyRequestsResponse({
    description: "Too many attempts. Try again later.",
  })
  verifyCode(@Body() dto: VerifyCodeDto): Promise<AuthTokensDto> {
    return this.authService.verifyCode(dto);
  }

  // Cada app renueva cada 15 min desde la misma IP del campus; el token firmado no se puede adivinar.
  @Public()
  @Throttle({ default: { limit: 1200, ttl: MINUTE } })
  @Post("refresh")
  @ApiOperation({ summary: "Refresh access token using a refresh token" })
  @ApiCreatedResponse({
    type: AuthTokensDto,
    description: "Tokens refreshed successfully",
  })
  @ApiBadRequestResponse({ description: "Invalid refresh token format" })
  @ApiUnauthorizedResponse({ description: "Invalid or expired refresh token" })
  refresh(@Body() dto: RefreshTokenDto): Promise<AuthTokensDto> {
    return this.authService.refresh(dto);
  }

  @Post("logout")
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Logout and revoke session" })
  @ApiOkResponse({
    type: LogoutResponseDto,
    description: "Logged out successfully",
  })
  @ApiUnauthorizedResponse({ description: "Invalid or missing token" })
  @ApiBadRequestResponse({ description: "Invalid request body" })
  logout(@Body() dto: LogoutDto): Promise<{ message: string }> {
    return this.authService.logout(dto);
  }

  @Get("me")
  @ApiBearerAuth()
  @ApiOperation({ summary: "Get current authenticated user" })
  @ApiOkResponse({ type: AuthUserDto, description: "Current user" })
  @ApiUnauthorizedResponse({ description: "Invalid or missing token" })
  getMe(@CurrentUser("sub") userId: string): Promise<AuthUserDto> {
    return this.authService.getMe(userId);
  }

  @Patch("me")
  @ApiBearerAuth()
  @ApiOperation({ summary: "Update the current user's display name" })
  @ApiOkResponse({ type: AuthUserDto, description: "Updated user" })
  @ApiUnauthorizedResponse({ description: "Invalid or missing token" })
  @ApiBadRequestResponse({ description: "Invalid request body" })
  updateMe(
    @CurrentUser("sub") userId: string,
    @Body() dto: UpdateMeDto,
  ): Promise<AuthUserDto> {
    return this.authService.updateMe(userId, dto);
  }
}
