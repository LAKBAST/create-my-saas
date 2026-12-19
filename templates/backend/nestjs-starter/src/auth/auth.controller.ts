import { IsString, MinLength } from 'class-validator';
import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { AuthRateLimit } from '../common/rate-limit/auth-rate-limit.decorator';
import { AppError } from '../common/errors/app.error';
import { UserPublicDto } from '../users/dto/user-public.dto';
import { User } from '../users/user.entity';
import { CurrentUser } from './current-user.decorator';
import { AuthService, AuthenticationResult, BrowserAuthenticationResult } from './auth.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { ChangePasswordDto, RequestPasswordResetDto, ResetPasswordDto } from './dto/password.dto';
import { VerifyEmailDto } from './dto/verification.dto';

class OAuthCallbackQuery { @IsString() @MinLength(1) state!: string; @IsString() @MinLength(1) code!: string; }

function cookieOptions(config: ConfigService, httpOnly: boolean): { httpOnly: boolean; secure: boolean; sameSite: 'lax' | 'strict' | 'none'; path: string; maxAge?: number } {
  const sameSite = config.get<string>('COOKIE_SAME_SITE', 'lax') as 'lax' | 'strict' | 'none';
  // The refresh credential is intentionally scoped to auth endpoints. The
  // non-HttpOnly CSRF value must be readable by frontend routes that issue
  // refresh/logout requests from outside /auth.
  return { httpOnly, secure: config.get<boolean>('COOKIE_SECURE', false), sameSite, path: httpOnly ? '/auth' : '/', maxAge: config.get<number>('REFRESH_TOKEN_EXPIRE_DAYS', 30) * 86_400_000 };
}

function clearBrowserSession(response: Response, config: ConfigService): void {
  response.clearCookie(config.get<string>('REFRESH_COOKIE_NAME', 'refresh_token'), cookieOptions(config, true));
  response.clearCookie(config.get<string>('CSRF_COOKIE_NAME', 'csrf_token'), cookieOptions(config, false));
}

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService, private readonly config: ConfigService) {}
  @Post('register') @AuthRateLimit('register')
  register(@Body() body: RegisterDto): Promise<UserPublicDto> { return this.authService.register(body); }
  @Post('login') @HttpCode(HttpStatus.OK) @AuthRateLimit('login')
  async login(@Body() body: LoginDto, @Req() req: Request, @Res({ passthrough: true }) response: Response): Promise<AuthenticationResult & { access_token: string; token_type: string; expires_in: number }> {
    return this.setBrowserSession(response, await this.authService.login(body, this.metadata(req)));
  }
  @Post('refresh') @HttpCode(HttpStatus.OK)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) response: Response): Promise<AuthenticationResult> {
    this.requireCsrf(req);
    return this.setBrowserSession(response, await this.authService.refresh(this.cookie(req, this.refreshCookieName()), this.metadata(req)));
  }
  @Post('logout') @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Req() req: Request, @Res({ passthrough: true }) response: Response): Promise<void> {
    this.requireCsrf(req);
    await this.authService.logout(this.cookie(req, this.refreshCookieName()));
    clearBrowserSession(response, this.config);
  }
  @Post('password/change') @HttpCode(HttpStatus.NO_CONTENT) @AuthRateLimit('password-change') @UseGuards(JwtAuthGuard)
  async changePassword(@CurrentUser() user: User, @Body() body: ChangePasswordDto, @Res({ passthrough: true }) response: Response): Promise<void> {
    await this.authService.changePassword(user, body.currentPassword, body.newPassword);
    clearBrowserSession(response, this.config);
  }
  @Post('password/reset/request') @HttpCode(HttpStatus.NO_CONTENT) @AuthRateLimit('password-reset-request')
  async requestReset(@Body() body: RequestPasswordResetDto): Promise<void> { await this.authService.requestPasswordReset(body.email.toLowerCase()); }
  @Post('password/reset/confirm') @HttpCode(HttpStatus.NO_CONTENT) @AuthRateLimit('password-reset-confirm')
  async reset(@Body() body: ResetPasswordDto): Promise<void> { await this.authService.resetPassword(body.token, body.newPassword); }
  @Post('email/verify') @HttpCode(HttpStatus.NO_CONTENT)
  async verify(@Body() body: VerifyEmailDto): Promise<void> { await this.authService.verifyEmail(body.token); }
  @Post('email/resend') @HttpCode(HttpStatus.NO_CONTENT) @UseGuards(JwtAuthGuard)
  async resend(@CurrentUser() user: User): Promise<void> { await this.authService.resendEmailVerification(user); }
  @Get('oauth/providers') providers(): Array<{ provider: string; configured: boolean }> { return this.authService.oauthProviders(); }
  @Get('oauth/:provider') @AuthRateLimit('oauth-start') startOAuth(@Param('provider') provider: string): Promise<{ authorizationUrl: string }> { return this.authService.oauthStart(provider); }
  @Get('oauth/:provider/start') @AuthRateLimit('oauth-start')
  async redirectOAuth(@Param('provider') provider: string, @Res() response: Response): Promise<void> {
    const { authorizationUrl } = await this.authService.oauthStart(provider);
    response.redirect(HttpStatus.TEMPORARY_REDIRECT, authorizationUrl);
  }
  @Get('oauth/:provider/callback') @AuthRateLimit('oauth-callback')
  async callbackOAuth(@Param('provider') provider: string, @Query() query: OAuthCallbackQuery, @Res({ passthrough: true }) response: Response): Promise<void> {
    const session = await this.authService.oauthCallback(provider, query.state, query.code);
    this.setBrowserSession(response, session);
    response.redirect(HttpStatus.SEE_OTHER, `${this.config.get<string>('FRONTEND_URL', 'http://localhost:3000').replace(/\/$/, '')}/auth/oauth/callback`);
  }
  private metadata(req: Request): { ip?: string; userAgent?: string } { return { ip: req.ip, userAgent: req.header('user-agent') }; }
  private refreshCookieName(): string { return this.config.get<string>('REFRESH_COOKIE_NAME', 'refresh_token'); }
  private csrfCookieName(): string { return this.config.get<string>('CSRF_COOKIE_NAME', 'csrf_token'); }
  private cookieOptions(httpOnly: boolean): { httpOnly: boolean; secure: boolean; sameSite: 'lax' | 'strict' | 'none'; path: string; maxAge?: number } {
    return cookieOptions(this.config, httpOnly);
  }
  private setBrowserSession(response: Response, session: BrowserAuthenticationResult): AuthenticationResult & { access_token: string; token_type: string; expires_in: number } {
    response.cookie(this.refreshCookieName(), session.refreshToken, this.cookieOptions(true));
    response.cookie(this.csrfCookieName(), randomBytes(32).toString('base64url'), this.cookieOptions(false));
    return { ...session.authentication, access_token: session.authentication.accessToken, token_type: 'bearer', expires_in: this.config.get<number>('ACCESS_TOKEN_EXPIRE_MINUTES', 15) * 60 };
  }
  private cookie(req: Request, name: string): string {
    return req.headers.cookie?.split(';').map((part) => part.trim().split('=', 2)).find(([key]) => key === name)?.[1] ?? '';
  }
  private requireCsrf(req: Request): void {
    const cookie = this.cookie(req, this.csrfCookieName()); const supplied = req.header('x-csrf-token') ?? '';
    if (!cookie || cookie.length !== supplied.length || !timingSafeEqual(Buffer.from(cookie), Buffer.from(supplied))) {
      throw new AppError('INVALID_CSRF_TOKEN', 'CSRF token is missing or invalid.', 403);
    }
  }
}

// User-management routes share the authentication services and rate-limit buckets.
@Controller('users')
export class UsersAuthController {
  constructor(private readonly auth: AuthService, private readonly config: ConfigService) {}
  @Post('me/password') @HttpCode(204) @AuthRateLimit('password-change') @UseGuards(JwtAuthGuard)
  async password(@CurrentUser() user: User, @Body() body: ChangePasswordDto, @Res({ passthrough: true }) response: Response): Promise<void> {
    await this.auth.changePassword(user, body.currentPassword, body.newPassword);
    clearBrowserSession(response, this.config);
  }
  @Post('password-reset/request') @HttpCode(202) @AuthRateLimit('password-reset-request')
  async requestReset(@Body() body: RequestPasswordResetDto) { await this.auth.requestPasswordReset(body.email.toLowerCase()); return { accepted: true }; }
  @Post('password-reset/confirm') @HttpCode(204) @AuthRateLimit('password-reset-confirm')
  async reset(@Body() body: ResetPasswordDto): Promise<void> { await this.auth.resetPassword(body.token, body.newPassword); }
  @Post('email-verification/request') @HttpCode(202) @UseGuards(JwtAuthGuard)
  async resend(@CurrentUser() user: User) { await this.auth.resendEmailVerification(user); return { accepted: true }; }
  @Post('email-verification/confirm') @HttpCode(200)
  verify(@Body() body: VerifyEmailDto) { return this.auth.verifyEmail(body.token); }
}
