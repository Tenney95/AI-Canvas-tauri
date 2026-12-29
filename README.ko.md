# AI Canvas Tauri

[简体中文](README.md) · [English](README.en.md) · [日本語](README.ja.md) · **한국어**

<p align="center">
  <img src="public/icons.svg" alt="AI Canvas Tauri Icon" width="140" height="140" />
</p>

**AI Canvas는 작업 파일을 내 컴퓨터에 저장하는 데스크톱 창작 도구입니다. 한 프로젝트에서 자료를 정리하고 AI로 이미지와 영상을 만든 뒤, 완성한 장면을 이어 붙여 한 편의 작품으로 편집할 수 있습니다.**

캐릭터 참고 이미지 한 장을 여러 이미지 노드에 연결해 구도를 비교하고 마음에 드는 컷을 스토리보드에 넣어 보세요. 시리즈를 만들 때는 회차마다 별도 캔버스에서 작업하면서 캐릭터, 배경, 소품을 모든 회차에서 함께 쓸 수 있습니다.

**[공식 사이트](https://aicanvasai.top/) · [온라인 체험](https://tenney95.github.io/AI-Canvas-tauri/#shotWrap) · [데스크톱 다운로드](https://github.com/Tenney95/AI-Canvas-tauri/releases/latest) · [설명서(중국어)](https://tenney95.github.io/AI-Canvas-tauri/manual.html) · [작품 공유](https://github.com/Tenney95/AI-Canvas-tauri/discussions) · [Afdian 후원](https://ifdian.net/a/AI-Canvas) · [개발 참여](#공동-개발자)**

[![GitHub Stars](https://img.shields.io/github/stars/Tenney95/AI-Canvas-tauri?style=flat&label=Star%20on%20GitHub)](https://github.com/Tenney95/AI-Canvas-tauri/stargazers)
![Version](https://img.shields.io/badge/version-0.12.3-6366f1)
![Tauri](https://img.shields.io/badge/Tauri-2-24c8db)
![React](https://img.shields.io/badge/React-19-61dafb)
![React Flow](https://img.shields.io/badge/React_Flow-12-ff0072)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178c6)
![License](https://img.shields.io/badge/license-source--available-f59e0b)

[주요 기능](#주요-기능) · [빠른 시작](#빠른-시작) · [화면 미리보기](#화면-미리보기) · [후원](#후원) · [소스에서 실행하기](#소스에서-실행하기) · [문서](#문서) · [라이선스](#라이선스)

## 주요 기능

| 제작 단계 | 할 수 있는 일 |
| --- | --- |
| [캔버스와 자료](https://tenney95.github.io/AI-Canvas-tauri/manual.html#canvas) | 글, 이미지, 영상, 오디오, 메모를 배치하고 노드를 연결해 프롬프트와 참고 자료를 전달합니다. 자주 쓰는 자료는 폴더와 태그로 정리합니다. |
| [대본과 회차 구성](https://tenney95.github.io/AI-Canvas-tauri/manual.html#script-asset-extraction) | 줄거리와 회차별 대본을 쓰고 인물 관계도를 만듭니다. 전체 대본에서 인물, 장소, 소품을 추출하고 검토한 뒤 라이브러리에 등록해 회차별로 연결합니다. |
| [스토리보드와 카메라](https://tenney95.github.io/AI-Canvas-tauri/manual.html#director) | 컷별로 구도, 동작, 대사, 길이를 정합니다. 3D 모델로 카메라 위치를 바꿔 보고 디렉터 화면에서 장면을 미리 확인한 뒤 Blender에서 다듬을 수 있습니다. |
| [생성과 워크플로](https://tenney95.github.io/AI-Canvas-tauri/manual.html#comfy) | 모델 서비스, 로컬 ComfyUI 또는 클라우드 워크플로를 연결해 이미지를 일괄 생성하고 영상, 더빙 음성, 음악을 만듭니다. |
| [애니메이션과 편집](https://tenney95.github.io/AI-Canvas-tauri/manual.html#shotlist-timeline) | 애니메이션을 프레임 단위로 편집해 GIF나 이미지 시퀀스로 내보냅니다. 완성한 클립을 스토리보드 순서로 타임라인에 보내 자막, 더빙, 전환 효과를 다듬고 영상을 내보냅니다. |
| [AI 어시스턴트](https://tenney95.github.io/AI-Canvas-tauri/manual.html#assistant) | 프로젝트 자료를 바탕으로 대본 수정, 스토리보드 검토, 캔버스 편집을 요청합니다. 읽기 전용 계획, 변경할 때마다 승인, 자율 실행 중에서 선택할 수 있습니다. |
| [플러그인과 MCP](https://tenney95.github.io/AI-Canvas-tauri/manual.html#plugins) | 새 노드와 도구를 추가합니다. 어시스턴트에 외부 MCP 서비스를 연결하거나 외부 클라이언트에 캔버스 조작 권한을 줄 수 있습니다. |
| [저장과 공유](https://tenney95.github.io/AI-Canvas-tauri/manual.html#storage) | 프로젝트와 미디어를 로컬 폴더에 보관합니다. 프로젝트 패키지를 내보내 다른 사람에게 전달하거나 S3 호환 스토리지를 통해 프로젝트 자료를 수동으로 동기화합니다. |

> **외부 도구를 연결하기 전에 권한을 확인하세요.** Python 플러그인은 현재 사용자 권한으로 실행됩니다. MCP 외부 제어는 기본적으로 꺼져 있습니다. 토큰을 가진 클라이언트는 프로젝트를 수정하거나 삭제하고 유료 모델을 호출할 수 있습니다.

## 빠른 시작

- **캔버스 체험하기**　[브라우저 데모](https://tenney95.github.io/AI-Canvas-tauri/#shotWrap)에서 ‘在浏览器里试用’을 눌러 노드를 옮기고 연결하거나 메모를 추가해 보세요. 생성 기능과 로컬 파일 작업에는 데스크톱 앱이 필요합니다.
- **스토리보드 만들기**　[데스크톱 앱](https://github.com/Tenney95/AI-Canvas-tauri/releases/latest)에서 새 프로젝트를 만들고 이미지 노드에 참고 이미지를 불러오세요. 스토리보드를 추가한 뒤 ‘역에 도착한다’, ‘편지를 건넨다’, ‘열차가 떠난다’를 한 줄씩 적고 첫 줄에 이미지 노드를 끌어다 놓으세요. [이 연습(중국어)](https://tenney95.github.io/AI-Canvas-tauri/manual.html#first-try-no-key)에는 API 키가 필요 없습니다.
- **이미지 생성하기**　설정 → API Key에서 제공업체를 추가하고 모델을 선택해 저장한 뒤 [이미지 생성 노드](https://tenney95.github.io/AI-Canvas-tauri/manual.html#first-try-generate)를 사용해 보세요. 클라우드 모델을 사용하면 선택한 입력 내용이 제공업체에 전송되며 요금이 부과될 수 있습니다.

## 화면 미리보기

![AI Canvas Tauri Screenshot](public/screenshot.png)

## 후원

### 개인 후원

AI Canvas Tauri가 도움이 되었다면 [Afdian (爱发电)](https://ifdian.net/a/AI-Canvas)에서 프로젝트를 후원하실 수 있습니다. 후원은 자율적으로, 무리가 없는 범위에서 해 주세요. 피드백, Star, 공유, 코드 기여도 모두 소중한 응원입니다. 자세한 소개는 [상단 고정 게시글](https://ifdian.net/p/172129e4e27a11f1b27452540025c377)을 참고해 주세요.

저는 후원 수입의 대부분을 따로 마련해 우수한 코드 기여자들과 나누고, 개발에 진지하게 참여하는 분들도 프로젝트 성장에 따른 수익을 함께 누릴 수 있도록 하겠습니다. 구체적인 선정 및 배분 방식은 추후 공개하겠습니다.

### 프로젝트 후원사

<table>
  <tr>
    <td align="center" width="140">
      <a href="https://www.runninghub.ai/call-api?source=github"><img src="doc/images/sponsors/runninghub-logo.png" alt="RunningHub API" width="80" height="80"></a><br>
      <a href="https://www.runninghub.ai/call-api?source=github"><strong>RunningHub API</strong></a>
    </td>
    <td>
      <strong>이 프로젝트를 지원해 주시는 <a href="https://www.runninghub.ai/call-api?source=github">RunningHub API</a>에 감사드립니다!</strong>
      <ul>
        <li>Seedance, Kling, MiniMax, Nano Banana, Veo 등 <strong>400개 이상의 모델과 8,000개 이상의 버전</strong>을 제공하며 국제 버전 모델도 이용할 수 있습니다.</li>
        <li><strong>높은 동시 처리 성능과 사용량 기반 요금제</strong>를 지원합니다. Seedance 온라인 도구는 <strong>초당 0.21위안부터</strong> 이용할 수 있습니다.</li>
        <li><strong>대본부터 완성 영상까지</strong> 무한 캔버스, ComfyUI, AI 에이전트 등 온라인 도구로 제작할 수 있습니다.</li>
        <li><strong>하나의 플랫폼</strong>에서 LLM, 멀티모달, 워크플로 API와 AI 앱을 이용할 수 있습니다.</li>
      </ul>
      <a href="https://www.runninghub.ai/call-api?source=github">모델 및 API 살펴보기</a> · 할인과 무료 API 테스트는 <a href="mailto:zhenyuedong@haima.me">zhenyuedong@haima.me</a>로 문의해 주세요.<br>
      <sub>모델, 버전, 가격, 혜택과 이용 권한은 RunningHub 공식 정보 및 계정에 적용되는 조건을 따릅니다.</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="140">
      <a href="https://metaso.cn/minimax-h3/?s=tauri"><img src="doc/images/sponsors/metasota-logo.png" alt="Meta Sota(秘塔科技)" width="120"></a><br>
      <a href="https://metaso.cn/minimax-h3/?s=tauri"><strong>Meta Sota</strong></a>
    </td>
    <td>
      <strong>MiniMax H3 동영상 생성 API｜Meta Sota(秘塔科技)</strong>
      <ul>
        <li><strong>GPU 8,000개</strong>를 기반으로 제공되는 서비스입니다. 768p는 <strong>초당 0.01위안</strong>부터, 1080p는 <strong>초당 0.016위안</strong>부터 이용할 수 있습니다.</li>
        <li>최대 <strong>30초</strong> 분량의 동영상을 한 번에 생성할 수 있으며 OpenAI 호환 API와 ComfyUI를 지원합니다. Meta Sota에 따르면 로컬에서 모델을 직접 운영하는 것보다 비용이 저렴합니다.</li>
        <li>【HappyWan】기간 한정 42% 할인!</li>
      </ul>
      <a href="https://metaso.cn/minimax-h3/?s=tauri">전용 링크로 가입</a>하면 무료 크레딧과 전용 할인 혜택을 받을 수 있습니다.
    </td>
  </tr>
</table>

## 기술 스택

| 기술 | 용도 |
| --- | --- |
| [Tauri 2](https://tauri.app/) + Rust | 데스크톱 셸, 창, 파일, 업데이트, 로컬 모델 및 시스템 기능 |
| [React 19](https://react.dev/) + TypeScript 6 | UI, 도메인 타입 및 엄격한 타입 검사 |
| [React Flow 12](https://reactflow.dev/) | 노드 캔버스, 연결 및 뷰 제어 |
| [Zustand 5](https://zustand.docs.pmnd.rs/) | 슬라이스 기반 전역 상태 관리 |
| [Tailwind CSS 3](https://tailwindcss.com/) | 컴포넌트 스타일 및 `canvas-*` 디자인 토큰 |
| [Vitest](https://vitest.dev/) | 자동화 테스트 |
| SQLite | 데스크톱 프로젝트, 캔버스, 영상 편집 및 프로젝트 대화 |
| IndexedDB | 로컬 설정과 앱 공용 데이터 |

## 소스에서 실행하기

### 환경 요구사항

아래 명령은 저장소 루트에서 실행하세요. 프런트엔드에는 Node.js 22.x(22.13.0 이상) 또는 24.x와 npm이 필요합니다. 데스크톱 개발에는 Rust와 [Tauri 시스템 종속성](https://v2.tauri.app/start/prerequisites/)도 필요합니다. Windows에서는 CMake와 Visual Studio의 ‘C++를 사용한 데스크톱 개발’ 워크로드를 설치하세요.

도구 설정과 문제 해결 방법은 [개발 가이드](doc/开发指南.md)를 참고하세요. 경량 디렉터는 Blender 없이 사용할 수 있습니다. Blender 편집과 AI 세트 제작에 필요한 추가 도구는 [설치 가이드](doc/导演台与Blender模块.md#手动安装)에 정리되어 있습니다. 두 문서 모두 중국어입니다.

### 의존성 설치

```bash
# 잠금 파일에 따라 의존성 설치
npm ci
```

### 개발 환경 실행

```bash
# 데스크톱 앱과 프런트엔드 함께 실행
npm run tauri dev

# 웹만 개발할 때는 이 명령으로 실행 (http://localhost:1420)
npm run dev
```

### 검사 및 빌드

```bash
# 린트, 앱과 테스트의 타입 검사, 단위 테스트
npm run check

# 프런트엔드 빌드
npm run build

# 프런트엔드와 MCP 어댑터를 포함한 데스크톱 앱 빌드
npm run tauri build
```

## 문서

- [온라인 사용 설명서(중국어)](https://tenney95.github.io/AI-Canvas-tauri/manual.html) · [오프라인 HTML](site/manual.html) · [릴리스 노트](https://github.com/Tenney95/AI-Canvas-tauri/releases)
- [MCP와 명령줄 도구(중국어)](doc/MCP控制模块.md)
- [모듈 문서 안내 (중국어)](doc/文档导航.md)
- [개발 가이드](doc/开发指南.md): 환경, 명령어, 디렉터리, 개발 규약, 디버깅, FAQ (중국어)
- [아키텍처 설명](doc/架构说明.md): 핵심 모듈, 데이터 흐름, 보안 경계, 성능 설계 (중국어)
- [플러그인 개발 규약 (중국어)](doc/插件开发规范.md): Manifest, JavaScript/Python, 노드, UI, 권한 및 릴리스
- [ComfyUI 워크플로 통합 설명](doc/ComfyUI工作流集成说明.md): 가져오기, IO 노드 감지, 콘텐츠·파라미터 주입, 결과 회수 (중국어)
- [대화형 캔버스 어시스턴트 기능 방안](doc/对话式画布助手-功能方案.md)
- [대화형 어시스턴트 에이전트 역량 구현 방안](doc/对话助手-Agent能力实施方案.md)
- [패키징 및 릴리스 절차](doc/打包与发版流程.md)

장기적인 엔지니어링 경계는 저장소의 [AGENTS.md](AGENTS.md)를 따르며, 아키텍처 결정 기록은 [`doc/adr/`](doc/adr/)에 있습니다.

## 라이선스

본 프로젝트는 **AI Canvas Tauri Source-Available License**에 따라 제공됩니다. 전체 조항은 [LICENSE](LICENSE)를 참고하세요.

학습, 연구, 내부 사용, 수정 및 통합 사용이 허용됩니다. 무단 스킨 판매, 화이트라벨 배포, 소스 코드 재판매, 상업적 재배포 및 본 프로젝트를 동종 제품으로 상업화하는 것은 금지됩니다.

본 프로젝트는 OSI 정의상 오픈소스가 아닙니다. 상업용 라이선스가 필요하시면 저작권자에게 문의하세요.

### 타사 소재

캔버스 노트의 툴바 및 속성 패널 시각 디자인은 [Excalidraw](https://github.com/excalidraw/excalidraw)를 참고했습니다. 라이선스는 [doc/licenses/excalidraw-MIT.txt](doc/licenses/excalidraw-MIT.txt)를 참고하세요.

## 연락처

Discord: [AI Canvas 커뮤니티 참여](https://discord.gg/wZ5Qqab78B)

개발 소통 QQ 그룹: 873354155

## 공동 개발자

함께 AI Canvas Tauri를 만들어 갈 개발자를 환영합니다. React / TypeScript, Tauri / Rust, 모델·워크플로 연동, 플러그인, 문서·번역 등 다양한 분야에서 참여하실 수 있습니다.

1. [개발 가이드](doc/开发指南.md)와 [모듈 문서 안내](doc/文档导航.md)를 읽어 주세요. 두 문서는 중국어로 제공됩니다.
2. 재현 가능한 문제는 [Issues](https://github.com/Tenney95/AI-Canvas-tauri/issues)에, 아이디어와 제안은 [Discussions](https://github.com/Tenney95/AI-Canvas-tauri/discussions)에 남겨 주세요. 큰 변경은 구현 전에 방향과 범위를 먼저 논의해 주세요.
3. 작은 변경부터 시작해 [Pull Request](https://github.com/Tenney95/AI-Canvas-tauri/pulls)에 해결하려는 문제, 변경 내용, 검증 방법과 실제 결과를 설명해 주세요.

우수한 코드 기여자와 후원 수입을 나누는 계획은 [후원 안내](#후원)를 참고해 주세요. 구체적인 선정 및 배분 방식은 추후 공개하겠습니다.

프로젝트에 기여해 주신 모든 분께 감사드립니다!

<p>
  <a href="https://github.com/zhurui0523" title="zhurui0523"><img src="https://images.weserv.nl/?url=github.com/zhurui0523.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="zhurui0523" /></a>
  <a href="https://github.com/stars-one" title="stars-one"><img src="https://images.weserv.nl/?url=github.com/stars-one.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="stars-one" /></a>
  <a href="https://github.com/luckcatlin2000" title="luckcatlin2000"><img src="https://images.weserv.nl/?url=github.com/luckcatlin2000.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="luckcatlin2000" /></a>
  <a href="https://github.com/Lazzz-y" title="Lazzz-y"><img src="https://images.weserv.nl/?url=github.com/Lazzz-y.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="Lazzz-y" /></a>
  <a href="https://github.com/lalanbv" title="lalanbv"><img src="https://images.weserv.nl/?url=github.com/lalanbv.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="lalanbv" /></a>
  <a href="https://github.com/xiaozangao" title="xiaozangao"><img src="https://images.weserv.nl/?url=github.com/xiaozangao.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="xiaozangao" /></a>
  <a href="https://github.com/orlova851986-debug" title="orlova851986-debug"><img src="https://images.weserv.nl/?url=github.com/orlova851986-debug.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="orlova851986-debug" /></a>
</p>
