import { useSearch } from "wouter";

const IconeGooglePlay = ({ className }: { className: string }) => (
  <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true"><path d="M22.018 13.298l-3.919 2.218-3.515-3.493 3.543-3.521 3.891 2.202a1.49 1.49 0 0 1 0 2.594zM1.337.924a1.486 1.486 0 0 0-.112.568v21.017c0 .217.045.419.124.6l11.155-11.087L1.337.924zm12.207 10.065l3.258-3.238L3.45.195a1.466 1.466 0 0 0-.946-.179l11.04 10.973zm0 2.067l-11 10.933c.298.036.612-.016.906-.183l13.324-7.54-3.23-3.21z"/></svg>
);
const IconeApple = ({ className }: { className: string }) => (
  <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true"><path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701"/></svg>
);

export default function BaixarApp() {
  const searchStr = useSearch();
  const params = new URLSearchParams(searchStr);
  const tipo = params.get("tipo") || "cliente";

  const ehMotorista = tipo === "motorista";
  const titulo = ehMotorista ? "Baixe o GoTaxi Pro" : "Baixe o GoTaxi";
  const subtitulo = ehMotorista
    ? "Faça login com seu WhatsApp e a senha que você cadastrou para começar a aceitar corridas."
    : "Faça login com seu WhatsApp e a senha que você cadastrou para pedir sua primeira corrida.";

  return (
    <div className="min-h-screen bg-gradient-to-br from-[#7C5CFC] to-[#5B3FD4] flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-md bg-white rounded-3xl shadow-2xl overflow-hidden">
        <div className="bg-[#7C5CFC] px-6 pt-8 pb-10 text-center">
          <div className="inline-flex w-20 h-20 rounded-3xl bg-yellow-400 items-center justify-center mb-4 text-5xl">
            🚖
          </div>
          <h1 className="text-3xl font-bold text-white">{titulo}</h1>
          <p className="text-white/90 text-sm mt-3 px-3">{subtitulo}</p>
        </div>
        <div className="p-6 space-y-3">
          <a
            href="https://play.google.com/store/apps/details?id=br.gotaxi.app"
            target="_blank"
            rel="noopener"
            className="flex items-center gap-3 w-full px-5 py-4 bg-black text-white rounded-2xl hover:bg-gray-900 transition"
          >
            <IconeGooglePlay className="w-8 h-8" />
            <div className="text-left leading-tight">
              <div className="text-xs opacity-80">DISPONÍVEL NO</div>
              <div className="text-lg font-bold">Google Play</div>
            </div>
          </a>
          <a
            href="https://apps.apple.com/app/gotaxi"
            target="_blank"
            rel="noopener"
            className="flex items-center gap-3 w-full px-5 py-4 bg-black text-white rounded-2xl hover:bg-gray-900 transition"
          >
            <IconeApple className="w-8 h-8" />
            <div className="text-left leading-tight">
              <div className="text-xs opacity-80">DISPONÍVEL NA</div>
              <div className="text-lg font-bold">App Store</div>
            </div>
          </a>
          <p className="text-center text-xs text-gray-500 pt-4">
            Sua conta já foi criada! Basta abrir o app e entrar.
          </p>
        </div>
      </div>
    </div>
  );
}
