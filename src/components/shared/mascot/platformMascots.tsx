/** 平台角色在可见时才加载 3D 模型。首帧、性能模式和不支持 WebGL 的环境沿用矢量图。 */
import { memo, useEffect, useRef, useState } from 'react';
import type {
  CanvasAgentMascotPlatform,
  CanvasAgentMascotPose,
} from '../../../types/canvasAgent';

interface PlatformMascotProps {
  platform: CanvasAgentMascotPlatform;
  pose?: CanvasAgentMascotPose;
  size?: number;
  isLead?: boolean;
  className?: string;
  theme?: 'light' | 'dark';
  reduceMotion?: boolean;
}

interface EyeStyle {
  cx1: number;
  cx2: number;
  cy: number;
  color: string;
  spark?: string;
  pixel?: boolean;
  mouthY?: number | null;
}

function CharacterEyes({
  pose,
  style,
}: {
  pose: CanvasAgentMascotPose;
  style: EyeStyle;
}) {
  const { cx1, cx2, cy, color, spark = 'var(--mascot-spark)', pixel = false, mouthY } = style;
  const midX = (cx1 + cx2) / 2;

  const eyes = (() => {
    if (pose === 'approved' || pose === 'handoff') {
      return (
        <g className="agent-mascot__eyes" stroke={color} strokeWidth="1.9" strokeLinecap="round" fill="none">
          <path d={`M${cx1 - 1.9} ${cy + 0.6}c.9-1.5 2.3-1.5 3.8 0`} />
          <path d={`M${cx2 - 1.9} ${cy + 0.6}c.9-1.5 2.3-1.5 3.8 0`} />
        </g>
      );
    }
    if (pose === 'error') {
      return (
        <g className="agent-mascot__eyes" stroke={color} strokeWidth="1.75" strokeLinecap="round">
          <path d={`M${cx1 - 1.5} ${cy - 1.5}l3 3M${cx1 + 1.5} ${cy - 1.5}l-3 3`} />
          <path d={`M${cx2 - 1.5} ${cy - 1.5}l3 3M${cx2 + 1.5} ${cy - 1.5}l-3 3`} />
        </g>
      );
    }
    if (pose === 'revising') {
      return (
        <g className="agent-mascot__eyes" fill={color}>
          <path d={`M${cx1 - 2.1} ${cy - 2.6}l3.4 1.1`} stroke={color} strokeWidth="1.35" strokeLinecap="round" />
          <path d={`M${cx2 + 2.1} ${cy - 2.6}l-3.4 1.1`} stroke={color} strokeWidth="1.35" strokeLinecap="round" />
          <circle cx={cx1} cy={cy + 0.5} r="1.35" />
          <circle cx={cx2} cy={cy + 0.5} r="1.35" />
        </g>
      );
    }
    if (pose === 'thinking') {
      return (
        <g className="agent-mascot__eyes" fill={color}>
          <ellipse cx={cx1 + 0.6} cy={cy - 0.8} rx="1.35" ry="1.65" />
          <ellipse cx={cx2 + 0.6} cy={cy - 0.8} rx="1.35" ry="1.65" />
          <circle cx={cx1 + 1} cy={cy - 1.4} r="0.45" fill={spark} />
          <circle cx={cx2 + 1} cy={cy - 1.4} r="0.45" fill={spark} />
        </g>
      );
    }
    if (pose === 'streaming' || pose === 'receiving' || pose === 'summoning') {
      return (
        <g className="agent-mascot__eyes" fill={color}>
          {pixel ? (
            <>
              <rect x={cx1 - 1.4} y={cy - 2} width="2.8" height="4" rx="0.5" />
              <rect x={cx2 - 1.4} y={cy - 2} width="2.8" height="4" rx="0.5" />
            </>
          ) : (
            <>
              <ellipse cx={cx1} cy={cy} rx="1.5" ry="2.1" />
              <ellipse cx={cx2} cy={cy} rx="1.5" ry="2.1" />
              <circle cx={cx1 + 0.55} cy={cy - 0.7} r="0.55" fill={spark} />
              <circle cx={cx2 + 0.55} cy={cy - 0.7} r="0.55" fill={spark} />
            </>
          )}
        </g>
      );
    }
    return (
      <g className="agent-mascot__eyes agent-mascot__eyes--blink" fill={color}>
        {pixel ? (
          <>
            <rect x={cx1 - 1.3} y={cy - 1.7} width="2.6" height="3.4" rx="0.4" />
            <rect x={cx2 - 1.3} y={cy - 1.7} width="2.6" height="3.4" rx="0.4" />
          </>
        ) : (
          <>
            <rect x={cx1 - 1.3} y={cy - 1.85} width="2.6" height="3.7" rx="1.3" />
            <rect x={cx2 - 1.3} y={cy - 1.85} width="2.6" height="3.7" rx="1.3" />
            <circle cx={cx1 + 0.45} cy={cy - 0.75} r="0.5" fill={spark} />
            <circle cx={cx2 + 0.45} cy={cy - 0.75} r="0.5" fill={spark} />
          </>
        )}
      </g>
    );
  })();

  const mouth = mouthY != null && pose !== 'error' && pose !== 'revising' ? (
    <path
      d={pose === 'approved' || pose === 'handoff'
        ? `M${midX - 2.3} ${mouthY}c1.3 1.5 3.3 1.5 4.6 0`
        : `M${midX - 1.6} ${mouthY}c.9.8 2.3.8 3.2 0`}
      fill="none"
      stroke={color}
      strokeWidth="1.25"
      strokeLinecap="round"
      opacity="0.78"
    />
  ) : null;

  return (
    <>
      {eyes}
      {mouth}
    </>
  );
}

function MascotCharacter({
  platform,
  pose,
}: {
  platform: CanvasAgentMascotPlatform;
  pose: CanvasAgentMascotPose;
}) {
  switch (platform) {
    case 'claude-code':
      // Claude 标志性暖陶土色像素方块小爪精灵（Claw'd 致敬剪影：两侧像素耳翼 + 底部 4 只像素小短腿）
      return (
        <g className="agent-mascot__character">
          {/* 4 只像素小短腿 */}
          <rect x="10.2" y="29.4" width="2.8" height="4.2" rx="0.8" fill="#b85a3a" />
          <rect x="15" y="29.4" width="2.8" height="4.2" rx="0.8" fill="#b85a3a" />
          <rect x="22.2" y="29.4" width="2.8" height="4.2" rx="0.8" fill="#b85a3a" />
          <rect x="27" y="29.4" width="2.8" height="4.2" rx="0.8" fill="#b85a3a" />
          {/* 两侧像素耳块 */}
          <rect x="5" y="16.2" width="3.8" height="6.2" rx="1.1" fill="#d97757" stroke="#9e4527" strokeWidth="1.1" />
          <rect x="31.2" y="16.2" width="3.8" height="6.2" rx="1.1" fill="#d97757" stroke="#9e4527" strokeWidth="1.1" />
          {/* 主体暖陶土像素块 */}
          <rect x="8.2" y="10.8" width="23.6" height="19.6" rx="3.2" fill="#e08060" stroke="#9e4527" strokeWidth="1.35" />
          {/* 顶部温暖高光条 */}
          <rect x="10.4" y="12.6" width="19.2" height="2.4" rx="1.1" fill="#f6b39b" opacity="0.55" />
          {/* 右上小星芒 */}
          <path d="M32.4 7.4l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z" fill="#e8926f" />
          <CharacterEyes pose={pose} style={{ cx1: 15.2, cx2: 24.8, cy: 20.2, color: '#2b1810', pixel: true, mouthY: 25.4 }} />
        </g>
      );

    case 'codex-app-server':
      // Codex / OpenAI 青绿六瓣花结机甲小圆灵（几何花结耳环 + 深色护目屏）
      return (
        <g className="agent-mascot__character">
          {/* 顶部小天线 */}
          <path d="M20 7.2v3.6" stroke="#10a37f" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="20" cy="6.4" r="2" fill="#34d399" stroke="#065f46" strokeWidth="1.1" />
          {/* 六瓣几何花结背光 */}
          <g fill="none" stroke="#10a37f" strokeWidth="1.5" opacity="0.85">
            <ellipse cx="20" cy="21" rx="13.2" ry="7.8" transform="rotate(30 20 21)" />
            <ellipse cx="20" cy="21" rx="13.2" ry="7.8" transform="rotate(-30 20 21)" />
          </g>
          {/* 圆润核心头盔 */}
          <rect x="8.8" y="11" width="22.4" height="20.2" rx="9" fill="#0f766e" stroke="#34d399" strokeWidth="1.4" />
          {/* 深色护目面屏 */}
          <rect x="11.6" y="15.2" width="16.8" height="10.4" rx="5.2" fill="#071f1b" stroke="#2dd4bf" strokeWidth="0.9" />
          <CharacterEyes pose={pose} style={{ cx1: 16.4, cx2: 23.6, cy: 20.2, color: '#5eead4', spark: '#ffffff', mouthY: null }} />
          {/* 底部能量灯 */}
          <rect x="17.2" y="27.4" width="5.6" height="1.8" rx="0.9" fill="#5eead4" opacity="0.85" />
        </g>
      );

    case 'antigravity-acp':
      // Antigravity 极光紫失重宇航员 + 倾斜悬浮星环
      return (
        <g className="agent-mascot__character">
          {/* 后层轨道星环 */}
          <path d="M5.6 24.2C4.2 19.6 10.6 14.4 20 12.2c9.4-2.2 16-0.4 15.2 4.2" fill="none" stroke="#a78bfa" strokeWidth="1.6" strokeLinecap="round" opacity="0.7" />
          {/* 宇航服圆头盔 */}
          <circle cx="20" cy="20.2" r="11.2" fill="#f3f0ff" stroke="#7c3aed" strokeWidth="1.5" />
          {/* 两侧宇航耳麦 */}
          <rect x="6.8" y="16.8" width="2.8" height="6.8" rx="1.4" fill="#8b5cf6" />
          <rect x="30.4" y="16.8" width="2.8" height="6.8" rx="1.4" fill="#8b5cf6" />
          {/* 极光深空护目面罩 */}
          <rect x="11.6" y="14.4" width="16.8" height="11.4" rx="5.6" fill="#1e1538" stroke="#a78bfa" strokeWidth="1" />
          {/* 面罩星光反光 */}
          <path d="M14 16.4c1.4-1 3.6-1.2 5.4-.8" stroke="#c4b5fd" strokeWidth="1.2" strokeLinecap="round" opacity="0.6" />
          <CharacterEyes pose={pose} style={{ cx1: 16.2, cx2: 23.8, cy: 20.1, color: '#c4b5fd', spark: '#ffffff', mouthY: null }} />
          {/* 前层悬浮星环 + 行星小珠 */}
          <path d="M6.4 24.8c2.6 3.2 11.4 3.4 19.4 0.8 5.2-1.7 8.4-4.4 9.2-7.2" fill="none" stroke="#8b5cf6" strokeWidth="1.75" strokeLinecap="round" />
          <circle cx="33.4" cy="17.8" r="1.8" fill="#38bdf8" />
          {/* 底部失重推进微光 */}
          <circle cx="17.5" cy="34.2" r="1.2" fill="#a78bfa" opacity="0.7" />
          <circle cx="22.5" cy="34.8" r="0.9" fill="#38bdf8" opacity="0.7" />
        </g>
      );

    case 'cursor-acp':
      // Cursor 霓虹青 3D 等轴棱镜方块光标精灵
      return (
        <g className="agent-mascot__character">
          {/* 等轴六边形 3D 立方体外壳 */}
          <polygon points="20,7.2 32.2,14 32.2,27.2 20,34 7.8,27.2 7.8,14" fill="#132230" stroke="#22d3ee" strokeWidth="1.45" strokeLinejoin="round" />
          {/* 顶面青蓝高光 */}
          <polygon points="20,7.2 32.2,14 20,20.4 7.8,14" fill="#0891b2" opacity="0.52" />
          {/* 右侧面深影 */}
          <polygon points="32.2,14 32.2,27.2 20,34 20,20.4" fill="#0f172a" opacity="0.55" />
          {/* 标志性白色发光光标三角 */}
          <polygon points="15.2,9.8 25.4,13.8 20.6,15.6 18.6,19.8" fill="#e0f2fe" opacity="0.92" />
          <CharacterEyes pose={pose} style={{ cx1: 15.6, cx2: 24.4, cy: 23.6, color: '#67e8f9', spark: '#ffffff', mouthY: 28.4 }} />
        </g>
      );

    case 'copilot-acp':
      // GitHub Copilot 标志性飞行员护目镜章鱼猫
      return (
        <g className="agent-mascot__character">
          {/* 底部迷你章鱼小触角 */}
          <path d="M11.6 29.8c-.4 2.4 1.6 3.6 3.2 2.4M18 30.8c0 2.4 2 3.2 3.2 1.8M25.6 29.8c.4 2.4 2.4 2.8 3.2 1.2" fill="none" stroke="#2563eb" strokeWidth="2.1" strokeLinecap="round" />
          {/* 飞行员猫耳头盔 */}
          <path d="M11.8 13.6L9.4 7.8l5.8 3.2h9.6l5.8-3.2-2.4 5.8c2.2 2.2 3.4 5.1 3.4 8.2 0 5.8-5.1 9.6-11.6 9.6S8.4 27.6 8.4 21.8c0-3.1 1.2-6 3.4-8.2z" fill="#1e3a5f" stroke="#60a5fa" strokeWidth="1.4" strokeLinejoin="round" />
          {/* 标志性超大双筒飞行护目镜 */}
          <rect x="8.2" y="14.6" width="10.4" height="8.2" rx="4.1" fill="#0f172a" stroke="#93c5fd" strokeWidth="1.6" />
          <rect x="21.4" y="14.6" width="10.4" height="8.2" rx="4.1" fill="#0f172a" stroke="#93c5fd" strokeWidth="1.6" />
          <path d="M18.6 18.6h2.8" stroke="#93c5fd" strokeWidth="1.8" />
          <CharacterEyes pose={pose} style={{ cx1: 13.4, cx2: 26.6, cy: 18.8, color: '#7dd3fc', spark: '#ffffff', mouthY: 26.6 }} />
        </g>
      );

    case 'kimi-acp':
      // Kimi 月之暗面弯月星灵（一轮银蓝弯月托起灵动月光脸庞 + 垂挂星芒）
      return (
        <g className="agent-mascot__character">
          {/* 柔和月晕 */}
          <circle cx="20.4" cy="20.6" r="12.4" fill="#60a5fa" opacity="0.16" />
          {/* 标志性弯月外轮廓 */}
          <path d="M24.8 8.4A12.4 12.4 0 1 0 31.8 26.8 9.8 9.8 0 1 1 24.8 8.4z" fill="#1e293b" stroke="#93c5fd" strokeWidth="1.5" strokeLinejoin="round" />
          {/* 月牙内侧柔和月光圆面 */}
          <circle cx="21.6" cy="21" r="8.6" fill="#eff6ff" stroke="#60a5fa" strokeWidth="1.2" />
          {/* 月尖垂挂四芒星 */}
          <path d="M31.6 11.4l.9 2.2 2.2.9-2.2.9-.9 2.2-.9-2.2-2.2-.9 2.2-.9z" fill="#93c5fd" />
          <ellipse cx="16.4" cy="23.2" rx="1.5" ry="0.9" fill="#93c5fd" opacity="0.5" />
          <ellipse cx="26.8" cy="23.2" rx="1.5" ry="0.9" fill="#93c5fd" opacity="0.5" />
          <CharacterEyes pose={pose} style={{ cx1: 18.4, cx2: 24.8, cy: 20.6, color: '#1e293b', spark: '#ffffff', mouthY: 24.6 }} />
        </g>
      );

    case 'doubao-acp':
      // 豆包 元气萌豆小精灵（圆润嫩绿双芽豆荚 + 软萌奶油笑脸 + 红扑扑腮红）
      return (
        <g className="agent-mascot__character">
          {/* 顶部元气双叶萌芽 */}
          <path d="M19.8 11.6c-2.8-4.4-7.4-4.2-7.8-1.4 2.4 1.6 5.2 2 7.8 1.4z" fill="#22c55e" stroke="#15803d" strokeWidth="1.15" />
          <path d="M20.2 11.6c2.8-4.4 7.4-4.2 7.8-1.4-2.4 1.6-5.2 2-7.8 1.4z" fill="#4ade80" stroke="#15803d" strokeWidth="1.15" />
          {/* 饱满小豆包外形 */}
          <path d="M9.6 22.8c0-6.6 4.4-11.6 10.4-11.6s10.4 5 10.4 11.6c0 5.6-4.2 9.8-10.4 9.8s-10.4-4.2-10.4-9.8z" fill="#dcfce7" stroke="#22c55e" strokeWidth="1.5" />
          {/* 奶油面颊 */}
          <ellipse cx="20" cy="22.8" rx="8.4" ry="7.4" fill="#ffffff" opacity="0.82" />
          <ellipse cx="13.2" cy="24.2" rx="2" ry="1.2" fill="#fb7185" opacity="0.48" />
          <ellipse cx="26.8" cy="24.2" rx="2" ry="1.2" fill="#fb7185" opacity="0.48" />
          <CharacterEyes pose={pose} style={{ cx1: 16.2, cx2: 23.8, cy: 21.4, color: '#14532d', spark: '#ffffff', mouthY: 25.4 }} />
        </g>
      );

    case 'workbuddy-acp':
      // WorkBuddy / CodeBuddy 腾讯蓝工牌小企鹅（圆滚滚蓝企鹅 + 经典红围巾 + 橙黄小嘴）
      return (
        <g className="agent-mascot__character">
          {/* 两侧小企鹅翅翼 */}
          <ellipse cx="8.2" cy="24.2" rx="2.6" ry="5.2" transform="rotate(18 8.2 24.2)" fill="#1d4ed8" />
          <ellipse cx="31.8" cy="24.2" rx="2.6" ry="5.2" transform="rotate(-18 31.8 24.2)" fill="#1d4ed8" />
          {/* 企鹅身体 */}
          <ellipse cx="20" cy="21.6" rx="11.2" ry="11.4" fill="#1e3a8a" stroke="#3b82f6" strokeWidth="1.35" />
          {/* 白色圆脸与肚皮 */}
          <path d="M12 22c0-5 3.6-8.4 8-8.4s8 3.4 8 8.4c0 4.8-3.4 8.8-8 8.8s-8-4-8-8.8z" fill="#f8fafc" />
          {/* 经典暖红围巾领结 */}
          <path d="M12.2 28.4c3.4 1.6 12.2 1.6 15.6 0l-.8 2.6c-4.2 1.2-9.8 1.2-14 0z" fill="#ef4444" />
          <rect x="23" y="29.6" width="3" height="4.2" rx="1" fill="#dc2626" />
          {/* 橙黄小企鹅嘴 */}
          <polygon points="17.8,22.8 22.2,22.8 20,25.6" fill="#f59e0b" stroke="#d97706" strokeWidth="0.7" strokeLinejoin="round" />
          <CharacterEyes pose={pose} style={{ cx1: 15.8, cx2: 24.2, cy: 19.6, color: '#0f172a', spark: '#ffffff', mouthY: null }} />
        </g>
      );

    case 'opencode-acp':
      // OpenCode 复古终端像素小电视（带 >_ 终端微标与 CRT 显示屏）
      return (
        <g className="agent-mascot__character">
          {/* 顶部双天线 */}
          <path d="M15.4 10.6l-2.4-3.6M24.6 10.6l2.4-3.6" stroke="#818cf8" strokeWidth="1.5" strokeLinecap="round" />
          {/* 底部支架小脚 */}
          <rect x="12.6" y="30.6" width="4.2" height="2.6" rx="1" fill="#4338ca" />
          <rect x="23.2" y="30.6" width="4.2" height="2.6" rx="1" fill="#4338ca" />
          {/* 终端机身 */}
          <rect x="7.4" y="10.4" width="25.2" height="20.6" rx="5" fill="#312e81" stroke="#818cf8" strokeWidth="1.45" />
          {/* 深色 CRT 屏幕 */}
          <rect x="10.2" y="13.2" width="19.6" height="14.2" rx="3" fill="#0f172a" stroke="#6366f1" strokeWidth="0.9" />
          {/* 左上角 >_ 终端提示符 */}
          <path d="M12.2 15.4l1.4 1.1-1.4 1.1M14.6 17.6h2.2" stroke="#818cf8" strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round" fill="none" />
          <CharacterEyes pose={pose} style={{ cx1: 16.2, cx2: 24.4, cy: 21.8, color: '#a5b4fc', spark: '#ffffff', pixel: true, mouthY: null }} />
        </g>
      );

    case 'cline-acp':
      // Cline 琥珀双目机械小工匠机器人（顶部圆顶天线 + 两侧齿轮螺栓耳）
      return (
        <g className="agent-mascot__character">
          {/* 顶部小天线球 */}
          <path d="M20 7.2v3.6" stroke="#f59e0b" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="20" cy="6.2" r="2.1" fill="#fbbf24" stroke="#b45309" strokeWidth="1.1" />
          {/* 两侧机械螺栓耳 */}
          <rect x="5.4" y="17.2" width="3.4" height="7.4" rx="1.4" fill="#d97706" stroke="#78350f" strokeWidth="1" />
          <rect x="31.2" y="17.2" width="3.4" height="7.4" rx="1.4" fill="#d97706" stroke="#78350f" strokeWidth="1" />
          {/* 琥珀机身 */}
          <rect x="8.6" y="11" width="22.8" height="20.4" rx="6.8" fill="#fef3c7" stroke="#f59e0b" strokeWidth="1.5" />
          {/* 金属面罩屏 */}
          <rect x="11.6" y="15.2" width="16.8" height="10.2" rx="4.2" fill="#292524" stroke="#fbbf24" strokeWidth="1" />
          {/* 下巴小格栅 */}
          <path d="M16.2 28.2h7.6" stroke="#d97706" strokeWidth="1.6" strokeLinecap="round" strokeDasharray="1.6 2" />
          <CharacterEyes pose={pose} style={{ cx1: 16.2, cx2: 23.8, cy: 20.3, color: '#fbbf24', spark: '#ffffff', mouthY: null }} />
        </g>
      );

    case 'deepseek':
      // DeepSeek 标志性深海喷水小蓝鲸（圆滚蓝鲸身 + 上翘尾鳍 + 头顶水花）
      return (
        <g className="agent-mascot__character">
          {/* 头顶可爱双水花 */}
          <path d="M17.2 11.4c-.6-2.4-2.4-3.6-4.2-3.2M18.8 11.4c.6-2.4 2.4-3.6 4.2-3.2" fill="none" stroke="#7dd3fc" strokeWidth="1.6" strokeLinecap="round" />
          {/* 上翘鲸尾鳍 */}
          <path d="M29.4 23.4c3.4-1.2 5.4-4.2 5.6-7.2-1.8 1.4-3.6 1.6-4.8.6-1.2 1-1.4 3.4-.8 6.6z" fill="#0284c7" stroke="#38bdf8" strokeWidth="1.1" strokeLinejoin="round" />
          <path d="M30.2 24.4c2.8.2 5.2-.6 6.2-2.6-1.8-.4-3.2.2-4.4 1.2z" fill="#0284c7" />
          {/* 蓝鲸胖嘟嘟主体 */}
          <path d="M6.8 23.4c0-6.8 4.8-11.6 12-11.6 6.6 0 11.2 4.4 11.6 10.6 0 5.4-4.4 9.2-11.4 9.2-7.4 0-12.2-3-12.2-8.2z" fill="#0ea5e9" stroke="#bae6fd" strokeWidth="1.35" />
          {/* 浅白鲸肚 */}
          <path d="M8.8 26.8c2.6 3.2 7.2 4.2 12.6 3.6 2.8-.4 5.2-1.6 6.6-3.4-5.2 1-12.8 1-19.2-.2z" fill="#e0f2fe" />
          <CharacterEyes pose={pose} style={{ cx1: 13.4, cx2: 20.6, cy: 20.8, color: '#0c4a6e', spark: '#ffffff', mouthY: 25.2 }} />
        </g>
      );

    case 'minimax':
      // MiniMax 霓虹珊瑚耳机声波小灵兽
      return (
        <g className="agent-mascot__character">
          {/* 耳机头梁 */}
          <path d="M9.4 20.2a10.6 10.6 0 0 1 21.2 0" fill="none" stroke="#f43f5e" strokeWidth="2.4" strokeLinecap="round" />
          {/* 左右耳罩 + 声波弧线 */}
          <rect x="6.4" y="17.8" width="3.8" height="7.4" rx="1.9" fill="#e11d48" />
          <rect x="29.8" y="17.8" width="3.8" height="7.4" rx="1.9" fill="#e11d48" />
          <path d="M4.2 19.2c-1 1.4-1 3.4 0 4.8M35.8 19.2c1 1.4 1 3.4 0 4.8" fill="none" stroke="#fb7185" strokeWidth="1.5" strokeLinecap="round" />
          {/* 圆润脸庞 */}
          <circle cx="20" cy="22" r="10.2" fill="#ffe4e6" stroke="#f43f5e" strokeWidth="1.4" />
          <ellipse cx="13.6" cy="24.2" rx="1.8" ry="1.1" fill="#fb7185" opacity="0.45" />
          <ellipse cx="26.4" cy="24.2" rx="1.8" ry="1.1" fill="#fb7185" opacity="0.45" />
          <CharacterEyes pose={pose} style={{ cx1: 16.2, cx2: 23.8, cy: 21.2, color: '#881337', spark: '#ffffff', mouthY: 25.4 }} />
        </g>
      );

    case 'qwen':
      // Qwen / 通义千问 紫曜双星尖耳小星灵
      return (
        <g className="agent-mascot__character">
          {/* 尖耳精灵轮廓 */}
          <path d="M11.6 14.4L9.2 7.8l6.2 3.8c1.5-.4 3.1-.6 4.6-.6s3.1.2 4.6.6l6.2-3.8-2.4 6.6c1.8 2 2.8 4.4 2.8 7.2 0 5.8-4.8 10.2-11.2 10.2S8.8 27.4 8.8 21.6c0-2.8 1-5.2 2.8-7.2z" fill="#ede9fe" stroke="#7c3aed" strokeWidth="1.45" strokeLinejoin="round" />
          {/* 额头标志性四芒星 */}
          <path d="M20 12.2l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" fill="#7c3aed" />
          <ellipse cx="13.4" cy="24.2" rx="1.7" ry="1" fill="#a78bfa" opacity="0.45" />
          <ellipse cx="26.6" cy="24.2" rx="1.7" ry="1" fill="#a78bfa" opacity="0.45" />
          <CharacterEyes pose={pose} style={{ cx1: 16, cx2: 24, cy: 21.8, color: '#3b0764', spark: '#ffffff', mouthY: 25.8 }} />
        </g>
      );

    case 'ai-canvas':
      return (
        <g className="agent-mascot__character" fill="var(--theme-text)">
          <circle cx="20" cy="20" r="13" />
          <circle cx="20" cy="20" r="13.25" fill="none" stroke="var(--theme-text)" strokeWidth="1.8" strokeDasharray="0.55 0.7" />
          <CharacterEyes pose={pose} style={{ cx1: 17.2, cx2: 22.8, cy: 20, color: 'var(--theme-card)' }} />
        </g>
      );
  }
}

function LeadCrown() {
  return (
    <g className="agent-mascot__crown" aria-hidden="true">
      <path
        d="M14.2 7.4L15.8 2.6l4.2 2.6 4.2-2.6 1.6 4.8z"
        fill="var(--accent-amber)"
        stroke="var(--theme-card)"
        strokeWidth="0.95"
        strokeLinejoin="round"
      />
    </g>
  );
}

function PoseBadge({ pose }: { pose: CanvasAgentMascotPose }) {
  if (pose === 'thinking') {
    return (
      <g className="agent-mascot__dots" fill="var(--mascot-accent)">
        <circle cx="31.4" cy="9.6" r="1.15" />
        <circle cx="34.2" cy="7.2" r="1.4" />
        <circle cx="36.8" cy="4.4" r="1.65" />
      </g>
    );
  }
  if (pose === 'approved' || pose === 'summoning') {
    return (
      <g fill="var(--accent-amber)">
        <path d="M34.2 5.2l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" />
      </g>
    );
  }
  if (pose === 'revising') {
    return (
      <path
        d="M34.4 7.6c0 1.8-1.4 3.2-2.2 3.2s-2.2-1.4-2.2-3.2c0-1.4 2.2-4 2.2-4s2.2 2.6 2.2 4z"
        fill="#38bdf8"
        stroke="var(--theme-card)"
        strokeWidth="0.7"
      />
    );
  }
  return null;
}

function PlatformMascot({
  platform,
  pose = 'idle',
  size = 34,
  isLead = false,
  className = '',
  theme,
  reduceMotion = false,
}: PlatformMascotProps) {
  const slotRef = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const host = slotRef.current;
    if (!host?.ownerDocument || typeof IntersectionObserver === 'undefined') return;
    const visibility = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), {
      rootMargin: '64px',
    });
    visibility.observe(host);
    return () => visibility.disconnect();
  }, []);

  useEffect(() => {
    const host = slotRef.current;
    if (!host || !visible || typeof WebGL2RenderingContext === 'undefined') return;
    const root = host.ownerDocument.documentElement;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    let revision = 0;
    let release: (() => void) | undefined;

    const refresh = () => {
      const current = ++revision;
      release?.();
      release = undefined;
      if (root.hasAttribute('data-performance-mode')) return;
      void import('./platformMascotScene').then(({ mountPlatformCanvas }) => {
        if (revision !== current) return;
        const colors = getComputedStyle(host);
        release = mountPlatformCanvas(host, {
          platform,
          pose,
          isLead,
          dark: (theme ?? root.dataset.theme) !== 'light',
          accent: colors.getPropertyValue('--mascot-accent').trim(),
          gold: colors.getPropertyValue('--accent-amber').trim(),
        }, size, reduceMotion || media.matches || root.dataset.appearanceMotion === 'reduced');
      }).catch(() => {
        // 首帧失败就保留矢量角色，不能挡住画布操作。
      });
    };

    refresh();
    const appearance = new MutationObserver(refresh);
    appearance.observe(root, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-performance-mode', 'data-appearance-motion'],
    });
    media.addEventListener('change', refresh);
    return () => {
      revision++;
      appearance.disconnect();
      media.removeEventListener('change', refresh);
      release?.();
    };
  }, [visible, platform, pose, isLead, size, theme, reduceMotion]);

  return (
    <span
      className={`agent-mascot relative ${reduceMotion ? '' : 'agent-mascot--' + pose} ${className}`}
      data-mascot-platform={platform}
      data-mascot-pose={pose}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <span ref={slotRef} className="peer agent-mascot__svg absolute inset-0" />
      <svg viewBox="0 0 40 40" width={size} height={size} className="agent-mascot__svg invisible peer-empty:visible">
        <MascotCharacter platform={platform} pose={pose} />
        {isLead && <LeadCrown />}
      </svg>
      <svg viewBox="0 0 40 40" className="pointer-events-none absolute inset-0 h-full w-full">
        <PoseBadge pose={pose} />
      </svg>
    </span>
  );
}

export default memo(PlatformMascot);
