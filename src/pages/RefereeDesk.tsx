import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ScoreButton } from "@/components/ui/score-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  Plus,
  RotateCcw,
  Clock,
  Trophy,
  Users,
  Flag,
  Zap,
  Pause,
  ArrowLeft,
  ArrowLeftRight,
  Coins,
  CircleDot,
  UserCheck,
  Stethoscope,
  Square,
  Loader2
} from "lucide-react";
import { useNavigate, useParams, useLocation } from "react-router-dom";
import { mockGames } from "@/data/mockData";
import { supabase } from "@/integrations/supabase/client";
import { onMatchCompleted } from "@/lib/tournament/phaseAdvancement";
import { getCasualMatch, casualMatchToGame, updateCasualMatch } from "@/lib/casualMatches";
import {
  beachPublicMatchToGame,
  beachWhatsappTextFromGame,
  getBeachPublicMatch,
  resolvePublicGameState,
  saveBeachPublicMatchState,
  formatMatchClock,
  liveElapsedSec,
  type BeachPublicMatch,
} from "@/lib/beachPublicApi";
import { TablesInsert, TablesUpdate, Database } from "@/integrations/supabase/types";
import {
  CoinChoice,
  CourtSide,
  Game,
  GameState,
  PointCategory,
  SetConfiguration,
  Timer,
} from "@/types/volleyball";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { useToast } from "@/components/ui/use-toast";
import { buildTimer, calculateRemainingSeconds, createDefaultGameState } from "@/lib/matchState";
import { loadMatchState, saveMatchState, subscribeToMatchState } from "@/lib/matchStateService";
import {
  enqueueOfflineOperation,
  hasPendingOfflineOperation,
  isLikelyOfflineError,
  processOfflineQueue,
} from "@/lib/offlineQueue";
import {
  loadLocalGameConfig,
  loadLocalMatchState,
  saveLocalGameConfig,
  saveLocalMatchState,
} from "@/lib/localStorage";
import { Label } from "@/components/ui/label";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useAuth } from "@/hooks/useAuth";
import { inferMatchFormat, parseGameModality, parseNumberArray } from "@/utils/parsers";
import { normalizeMatchStatus } from "@/utils/matchStatus";
import { buildPlayersFromTeam } from "@/utils/teamPlayers";
import nilsonBall from '@/assets/nilson.png';
import miasaBall from '@/assets/miasa.png';

type Json = Database['public']['Tables']['match_states']['Row']['scores'];

type CoinSide = "heads" | "tails";
type SetConfigStep =
  | "jersey"
  | "coin"
  | "firstChoice"
  | "secondChoice"
  | "serviceOrderA"
  | "serviceOrderB";

const mainCategories = [
  { value: 'ATTACK', label: 'Ataque' },
  { value: 'BLOCK', label: 'Bloqueio' },
  { value: 'SERVE_POINT', label: 'Ponto de Saque' },
  { value: 'OPPONENT_ERROR', label: 'Erro adversário' }
];

const coinLabels: Record<CoinSide, string> = {
  heads: 'Bola A',
  tails: 'Bola B'
};

export default function RefereeDesk() {
  const params = useParams();
  const location = useLocation();
  // Suporta tanto /referee/:gameId quanto /casual-matches/:id/referee
  const gameId = params.gameId || params.id;
  const isCasualMatch = location.pathname.includes('/casual-matches/');
  const isPublicCasual = location.pathname.includes('/avulso/');
  const navigate = useNavigate();
  const { toast } = useToast();
  const { user } = useAuth();
  const [game, setGame] = useState<Game | null>(null);
  const [gameState, setGameState] = useState<GameState | null>(null);
  const [showPointCategories, setShowPointCategories] = useState<'A' | 'B' | null>(null);
  const [timer, setTimer] = useState<number | null>(null);
  const [showSideSwitchAlert, setShowSideSwitchAlert] = useState(false);
  const [gameHistory, setGameHistory] = useState<GameState[]>([]);
  const [coinDialogOpen, setCoinDialogOpen] = useState(false);
  const [coinResult, setCoinResult] = useState<CoinSide | null>(null);
  const [isFlippingCoin, setIsFlippingCoin] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isApplyingSetConfig, setIsApplyingSetConfig] = useState(false);
  const [usingMatchStateFallback, setUsingMatchStateFallback] = useState(false);
  const [publicClock, setPublicClock] = useState<Pick<BeachPublicMatch, 'elapsed_sec' | 'clock_started_at' | 'clock_running' | 'status'> | null>(null);
  const [clockTick, setClockTick] = useState(0);
  const flipIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const flipTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const lastCompletedTimeoutId = useRef<string | null>(null);
  const fallbackWarningDisplayed = useRef(false);
  const offlineNoticeDisplayed = useRef(false);
  const isAutoCheckingRef = useRef(false);
  const isFinalizingRef = useRef(false);
  const [setConfigDialogOpen, setSetConfigDialogOpen] = useState(false);
  const [setConfigStep, setSetConfigStep] = useState(0);
  const [teamSetupForm, setTeamSetupForm] = useState<Record<'A' | 'B', { jerseyAssignment: Record<string, number | null>; serviceOrder: number[] }>>({
    A: { jerseyAssignment: {}, serviceOrder: [] },
    B: { jerseyAssignment: {}, serviceOrder: [] },
  });
  const [coinWinnerSelection, setCoinWinnerSelection] = useState<'A' | 'B' | null>(null);
  const [firstChoiceTeamState, setFirstChoiceTeamState] = useState<'A' | 'B'>('A');
  const [firstChoiceOption, setFirstChoiceOption] = useState<CoinChoice>('serve');
  const [secondChoiceServeDecision, setSecondChoiceServeDecision] = useState<'serve' | 'receive' | null>(null);
  const [sideSelections, setSideSelections] = useState<{ A: CourtSide | null; B: CourtSide | null }>({ A: null, B: null });
  const [pointConfirmation, setPointConfirmation] = useState<{
    team: 'A' | 'B';
    category?: PointCategory;
    message: string;
  } | null>(null);

  const getPlayersByTeam = useCallback(
    (team: 'A' | 'B') => {
      if (!game) return [];
      return team === 'A' ? game.teamA.players ?? [] : game.teamB.players ?? [];
    },
    [game]
  );

  const getDefaultJerseyAssignment = useCallback(
    (team: 'A' | 'B') => {
      const players = getPlayersByTeam(team);
      const assignment: Record<string, number> = {};
      players.forEach((_, index) => {
        assignment[String(index + 1)] = index;
      });
      return assignment;
    },
    [getPlayersByTeam]
  );

  const getDefaultServiceOrder = useCallback(
    (team: 'A' | 'B') => {
      const players = getPlayersByTeam(team);
      if (!players.length) {
        return [1, 2];
      }
      return players.map((_, index) => index + 1);
    },
    [getPlayersByTeam]
  );

  const getPlayerNameByJersey = useCallback(
    (team: 'A' | 'B', jersey: number) => {
      const players = getPlayersByTeam(team);
      const assignment = teamSetupForm[team].jerseyAssignment[String(jersey)];
      return players[assignment ?? 0]?.name ?? `Jogador ${jersey}`;
    },
    [getPlayersByTeam, teamSetupForm]
  );

  const getTimeoutLabel = useCallback(
    (team: 'A' | 'B') => {
      const players = getPlayersByTeam(team);
      if (!players.length) {
        return team === 'A' ? 'A' : 'B';
      }
      const [firstPlayer, secondPlayer] = players;
      const primaryName = firstPlayer?.name?.trim() ?? (team === 'A' ? 'A' : 'B');
      const secondaryInitial = secondPlayer?.name?.trim()?.charAt(0)?.toUpperCase() ?? '';
      return `${primaryName}${secondaryInitial ? ` ${secondaryInitial}` : ''}`;
    },
    [getPlayersByTeam]
  );

  const currentSetIndex = Math.max(0, (gameState?.currentSet ?? 1) - 1);
  const currentSetNumber = gameState?.currentSet ?? 1;
  const currentSetConfig = gameState?.setConfigurations?.[currentSetIndex];
  const previousSetConfig = currentSetIndex > 0 ? gameState?.setConfigurations?.[currentSetIndex - 1] : undefined;
  const isCurrentSetConfigured = Boolean(currentSetConfig?.isConfigured);
  const previousCoinWinner = previousSetConfig?.coinToss?.winner;
  const previousCoinLoser = previousSetConfig?.coinToss?.loser ?? (previousCoinWinner ? (previousCoinWinner === 'A' ? 'B' : 'A') : undefined);
  const isFirstSet = currentSetNumber === 1;
  const requiresCoinToss = currentSetNumber === 1 || currentSetNumber >= 3;

  const handleCoinWinnerChange = useCallback((team: 'A' | 'B') => {
    setCoinWinnerSelection(team);
    setFirstChoiceTeamState(team);
  }, []);

  const handleFirstChoiceOptionChange = useCallback((option: CoinChoice) => {
    setFirstChoiceOption(option);
    if (option !== 'side') {
      setSecondChoiceServeDecision(null);
    }
  }, []);

  const handleSecondChoiceDecisionChange = useCallback((decision: 'serve' | 'receive') => {
    setSecondChoiceServeDecision(decision);
  }, []);

  const handleSideSelectionChange = useCallback((team: 'A' | 'B', side: CourtSide) => {
    setSideSelections(prev => ({ ...prev, [team]: side }));
  }, []);

  const handleJerseyAssignmentChange = useCallback(
    (team: 'A' | 'B', jerseyNumber: number, playerIndex: number) => {
      setTeamSetupForm(prev => {
        const current = prev[team];
        const updatedAssignment: Record<string, number | null> = { ...current.jerseyAssignment };
        const jerseyKey = String(jerseyNumber);
        const otherEntry = Object.entries(updatedAssignment).find(([, value]) => value === playerIndex);
        if (otherEntry && otherEntry[0] !== jerseyKey) {
          updatedAssignment[otherEntry[0]] = updatedAssignment[jerseyKey] ?? null;
        }
        updatedAssignment[jerseyKey] = playerIndex;
        return {
          ...prev,
          [team]: {
            ...current,
            jerseyAssignment: updatedAssignment,
          },
        };
      });
    },
    []
  );

  const handleServiceOrderChange = useCallback(
    (team: 'A' | 'B', positionIndex: number, jerseyNumber: number) => {
      setTeamSetupForm(prev => {
        const current = prev[team];
        const order = [...current.serviceOrder];
        const existingIndex = order.findIndex(value => value === jerseyNumber);
        if (existingIndex !== -1 && existingIndex !== positionIndex) {
          const temp = order[positionIndex];
          order[existingIndex] = temp;
        }
        order[positionIndex] = jerseyNumber;
        return {
          ...prev,
          [team]: {
            ...current,
            serviceOrder: order,
          },
        };
      });
    },
    []
  );

  const handleServiceOrderPreset = useCallback(
    (team: 'A' | 'B', order: number[]) => {
      setTeamSetupForm(prev => ({
        ...prev,
        [team]: {
          ...prev[team],
          serviceOrder: [...order],
        },
      }));
    },
    []
  );

  const getTeamPlayerCount = useCallback(
    (team: 'A' | 'B') => {
      const players = getPlayersByTeam(team);
      const defaultOrder = getDefaultServiceOrder(team);
      return Math.max(players.length, defaultOrder.length);
    },
    [getDefaultServiceOrder, getPlayersByTeam]
  );

  const isTeamJerseyConfigured = useCallback(
    (team: 'A' | 'B') => {
      const playerCount = getTeamPlayerCount(team);
      const assignment = teamSetupForm[team].jerseyAssignment;
      const assignedPlayers = new Set<number>();

      for (let index = 1; index <= playerCount; index += 1) {
        const value = assignment[String(index)];
        if (typeof value !== 'number' || Number.isNaN(value)) {
          return false;
        }
        assignedPlayers.add(value);
      }

      return assignedPlayers.size >= playerCount;
    },
    [getTeamPlayerCount, teamSetupForm]
  );

  const isTeamServiceOrderConfigured = useCallback(
    (team: 'A' | 'B') => {
      const defaultOrder = getDefaultServiceOrder(team);
      const playerCount = getTeamPlayerCount(team);
      const source = teamSetupForm[team].serviceOrder.length
        ? [...teamSetupForm[team].serviceOrder]
        : [...defaultOrder];

      defaultOrder.forEach(number => {
        if (!source.includes(number)) {
          source.push(number);
        }
      });

      const uniqueOrder = new Set<number>();
      for (let index = 0; index < playerCount; index += 1) {
        const value = source[index];
        if (typeof value !== 'number' || Number.isNaN(value)) {
          return false;
        }
        uniqueOrder.add(value);
      }

      return uniqueOrder.size >= playerCount;
    },
    [getDefaultServiceOrder, getTeamPlayerCount, teamSetupForm]
  );

  const isSetConfigurationValid = useMemo(() => {
    const firstTeam = firstChoiceTeamState;
    const secondTeam = firstTeam === 'A' ? 'B' : 'A';
    const sideTeam = firstChoiceOption === 'side' ? firstTeam : secondTeam;
    const sideSelected = sideSelections[sideTeam] !== null;
    const secondChoiceValid = firstChoiceOption === 'side' ? secondChoiceServeDecision !== null : true;
    const coinValid = requiresCoinToss ? coinWinnerSelection !== null : true;

    return (
      coinValid &&
      secondChoiceValid &&
      sideSelected &&
      isTeamJerseyConfigured('A') &&
      isTeamJerseyConfigured('B') &&
      isTeamServiceOrderConfigured('A') &&
      isTeamServiceOrderConfigured('B')
    );
  }, [
    firstChoiceTeamState,
    firstChoiceOption,
    sideSelections,
    secondChoiceServeDecision,
    requiresCoinToss,
    coinWinnerSelection,
    isTeamJerseyConfigured,
    isTeamServiceOrderConfigured,
  ]);

  const setConfigSteps = useMemo<SetConfigStep[]>(() => {
    const steps: SetConfigStep[] = [];
    if (isFirstSet) {
      steps.push('jersey');
    }
    // Só adiciona 'coin' se for necessário fazer o sorteio
    if (requiresCoinToss) {
      steps.push('coin');
    }
    steps.push('firstChoice', 'secondChoice', 'serviceOrderA', 'serviceOrderB');
    return steps;
  }, [isFirstSet, requiresCoinToss]);

  const currentConfigStep = useMemo<SetConfigStep | null>(() => {
    if (!setConfigSteps.length) {
      return null;
    }
    const safeIndex = Math.min(setConfigStep, setConfigSteps.length - 1);
    return setConfigSteps[safeIndex] ?? null;
  }, [setConfigStep, setConfigSteps]);

  const isCurrentStepValid = useMemo(() => {
    if (!currentConfigStep) {
      return true;
    }

    switch (currentConfigStep) {
      case 'jersey':
        return isTeamJerseyConfigured('A') && isTeamJerseyConfigured('B');
      case 'coin':
        return requiresCoinToss ? coinWinnerSelection !== null : true;
      case 'firstChoice':
        return firstChoiceOption === 'side'
          ? sideSelections[firstChoiceTeamState] !== null
          : true;
      case 'secondChoice': {
        const secondTeam = firstChoiceTeamState === 'A' ? 'B' : 'A';
        return firstChoiceOption === 'side'
          ? secondChoiceServeDecision !== null
          : sideSelections[secondTeam] !== null;
      }
      case 'serviceOrderA':
        return isTeamServiceOrderConfigured('A');
      case 'serviceOrderB':
        return isTeamServiceOrderConfigured('B');
      default:
        return true;
    }
  }, [
    coinWinnerSelection,
    currentConfigStep,
    firstChoiceOption,
    firstChoiceTeamState,
    isTeamJerseyConfigured,
    isTeamServiceOrderConfigured,
    requiresCoinToss,
    secondChoiceServeDecision,
    sideSelections,
  ]);


  const notifyFallbackActivated = useCallback(() => {
    if (fallbackWarningDisplayed.current) return;
    fallbackWarningDisplayed.current = true;
    toast({
      title: 'Modo de compatibilidade ativado',
      description:
        'Não foi possível acessar a tabela de estados avançados. Apenas os placares básicos serão salvos remotamente.',
    });
  }, [toast]);

  const showOfflineSyncNotice = useCallback(() => {
    if (offlineNoticeDisplayed.current) return;
    offlineNoticeDisplayed.current = true;
    toast({
      title: 'Conexão instável',
      description: 'As ações foram salvas localmente e serão sincronizadas assim que possível.',
    });
  }, [toast]);

  const ensureMatchInProgress = useCallback(async () => {
    if (!game?.id) {
      return;
    }
    if (game.status === 'em_andamento') {
      return;
    }

    try {
      const { error } = await supabase
        .from('matches')
        .update({ status: 'in_progress' as TablesUpdate<'matches'>['status'] })
        .eq('id', game.id);
      if (error) {
        throw error;
      }
      setGame(prev => (prev ? { ...prev, status: 'em_andamento' } : prev));
    } catch (error) {
      if (isLikelyOfflineError(error)) {
        enqueueOfflineOperation('updateMatch', {
          matchId: game.id,
          values: { status: 'in_progress' as TablesUpdate<'matches'>['status'] },
        });
        setGame(prev => (prev ? { ...prev, status: 'em_andamento' } : prev));
        showOfflineSyncNotice();
      } else {
        console.error('Failed to update match status to in progress', error);
      }
    }
  }, [game, showOfflineSyncNotice]);

  const ensureRefereeAssigned = useCallback(async () => {
    if (!game?.id || !user?.id || isCasualMatch || isPublicCasual) {
      return;
    }

    try {
      const { error } = await supabase
        .from('matches')
        .update({ referee_id: user.id })
        .eq('id', game.id);
      if (error) {
        throw error;
      }
    } catch (error) {
      if (isLikelyOfflineError(error)) {
        enqueueOfflineOperation('updateMatch', {
          matchId: game.id,
          values: { referee_id: user.id },
        });
        showOfflineSyncNotice();
      } else {
        console.error('Failed to assign referee to match', error);
      }
    }
  }, [game?.id, isCasualMatch, isPublicCasual, showOfflineSyncNotice, user?.id]);

  const getCompletedMatchUpdatePayload = useCallback((): TablesUpdate<'matches'> => {
    const payload: TablesUpdate<'matches'> = { status: 'completed' };
    if (user?.id) {
      payload.referee_id = user.id;
    }
    return payload;
  }, [user?.id]);

  useEffect(() => {
    void processOfflineQueue();
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const AudioContextClass =
      window.AudioContext ||
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return;
    if (!audioContextRef.current) {
      audioContextRef.current = new AudioContextClass();
    }
    return () => {
      if (audioContextRef.current?.state !== 'closed') {
        audioContextRef.current?.close().catch(() => undefined);
      }
    };
  }, []);

  const playTone = useCallback((frequency: number, startOffset = 0, duration = 0.6) => {
    const context = audioContextRef.current;
    if (!context) return;
    if (context.state === 'suspended') {
      void context.resume();
    }

    const startTime = context.currentTime + startOffset;
    const oscillator = context.createOscillator();
    const gainNode = context.createGain();

    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(frequency, startTime);
    oscillator.connect(gainNode);
    gainNode.connect(context.destination);

    const attack = 0.01;
    const release = Math.max(duration - attack, 0.2);
    gainNode.gain.setValueAtTime(0.0001, startTime);
    gainNode.gain.exponentialRampToValueAtTime(0.18, startTime + attack);
    gainNode.gain.exponentialRampToValueAtTime(0.0001, startTime + attack + release);

    oscillator.start(startTime);
    oscillator.stop(startTime + attack + release);
    oscillator.onended = () => {
      oscillator.disconnect();
      gainNode.disconnect();
    };
  }, []);

  const playAlert = useCallback(
    (_type: 'timeout' | 'sideSwitch') => {
      playTone(1568, 0, 0.35);
      playTone(2093, 0.1, 0.35);
      playTone(2637, 0.2, 0.45);
    },
    [playTone]
  );

  const coinResultLabel = useMemo(() => (coinResult ? coinLabels[coinResult] : null), [coinResult]);

  useEffect(() => {
    if (!isPublicCasual || !publicClock?.clock_running) return;
    const id = window.setInterval(() => setClockTick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, [isPublicCasual, publicClock?.clock_running]);

  const snapshotState = useCallback((state: GameState): GameState => {
    return JSON.parse(JSON.stringify(state)) as GameState;
  }, []);

  const persistState = useCallback(
    async (newState: GameState, options?: { skipLocalUpdate?: boolean }) => {
      const previousState = gameState ? snapshotState(gameState) : null;
      if (!options?.skipLocalUpdate) {
        setGameState(newState);
      }
      saveLocalMatchState(newState);

      setIsSyncing(true);
      try {
        if (isPublicCasual) {
          const { match } = await saveBeachPublicMatchState(newState.gameId, newState);
          setPublicClock(match);
          setUsingMatchStateFallback(false);
          fallbackWarningDisplayed.current = false;
          offlineNoticeDisplayed.current = false;
          return;
        }
        await ensureRefereeAssigned();
        const isCasualMatchPersist = !game?.tournamentId || game.tournamentId === '';
        const { usedFallback } = await saveMatchState(newState, isCasualMatchPersist);
        if (usedFallback) {
          notifyFallbackActivated();
        } else {
          fallbackWarningDisplayed.current = false;
        }
        setUsingMatchStateFallback(usedFallback);
        offlineNoticeDisplayed.current = false;
      } catch (error) {
        if (isLikelyOfflineError(error)) {
          enqueueOfflineOperation('saveMatchState', { state: newState });
          showOfflineSyncNotice();
          return;
        }
        console.error('Failed to persist match state', error);
        toast({
          title: 'Erro ao salvar estado do jogo',
          description: error instanceof Error ? error.message : 'Erro desconhecido ao salvar os dados.',
          variant: 'destructive',
        });
        if (previousState && !options?.skipLocalUpdate) {
          setGameState(previousState);
          saveLocalMatchState(previousState);
        }
        throw error;
      } finally {
        setIsSyncing(false);
      }
    },
    [
      gameState,
      notifyFallbackActivated,
      showOfflineSyncNotice,
      snapshotState,
      toast,
      ensureRefereeAssigned,
      game?.tournamentId,
      isPublicCasual,
    ]
  );

  const logMatchEvent = useCallback(
    async (params: {
      eventType: string;
      team?: 'A' | 'B';
      pointCategory?: PointCategory;
      description?: string;
      metadata?: Record<string, unknown>;
      setNumber?: number;
    }) => {
      if (!gameId || isPublicCasual) return;
      const { eventType, team, pointCategory, description, metadata, setNumber } = params;
      const payload: TablesInsert<'match_events'> = {
        match_id: isCasualMatch ? null : gameId,
        casual_match_id: isCasualMatch ? gameId : null,
        set_number: setNumber ?? gameState?.currentSet ?? null,
        event_type: eventType,
        team: team ?? null,
        point_category: pointCategory ?? null,
        description: description ?? null,
        metadata: (metadata ? JSON.parse(JSON.stringify(metadata)) : null) as Json,
      };

      try {
        const { error } = await supabase.from('match_events').insert([payload]);
        if (error) {
          throw error;
        }
      } catch (error) {
        if (isLikelyOfflineError(error)) {
          enqueueOfflineOperation('logMatchEvent', { event: payload });
          showOfflineSyncNotice();
        } else {
          console.error('Failed to log match event', error);
        }
      }
    },
    [gameId, gameState?.currentSet, showOfflineSyncNotice, isCasualMatch, isPublicCasual]
  );

  const finalizeTimeout = useCallback(
    async (activeTimer: NonNullable<GameState['activeTimer']>) => {
      if (!gameState) return;
      if (lastCompletedTimeoutId.current === activeTimer.id) {
        return;
      }
      lastCompletedTimeoutId.current = activeTimer.id;

      if (gameState.activeTimer && gameState.activeTimer.id !== activeTimer.id) {
        return;
      }

      const endedAt = new Date().toISOString();
      if (!isPublicCasual) {
      try {
        const { error } = await supabase
          .from('match_timeouts')
          .update({ ended_at: endedAt })
          .eq('id', activeTimer.id);
        if (error) {
          throw error;
        }
      } catch (error) {
        if (isLikelyOfflineError(error)) {
          enqueueOfflineOperation('finalizeTimeout', { id: activeTimer.id, ended_at: endedAt });
          showOfflineSyncNotice();
        } else {
          console.error('Failed to close timeout record', error);
        }
      }
      }

      const updatedState: GameState = {
        ...snapshotState(gameState),
        activeTimer: null,
      };

      try {
        await persistState(updatedState);
        await logMatchEvent({
          eventType: 'TIMEOUT_ENDED',
          team: activeTimer.team,
          metadata: {
            type: activeTimer.type,
            durationSec: activeTimer.durationSec,
          },
        });
      } catch (error) {
        // Errors already surfaced in persistState
      }
    },
    [gameState, logMatchEvent, persistState, showOfflineSyncNotice, snapshotState, isPublicCasual]
  );

  // Function to refresh team names from database
  const refreshTeamNames = useCallback(async () => {
    if (!gameId || !game) {
      return;
    }
    
    try {
      // Para casual matches, não precisa buscar nomes (já estão no game)
      if (isCasualMatch || isPublicCasual) {
        return;
      }
      
      const { data: match, error: matchError } = await supabase
        .from('matches')
        .select('team_a_id, team_b_id')
        .eq('id', gameId)
        .single();
      
      if (matchError || !match) {
        return;
      }
      
      const { data: teams, error: teamsError } = await supabase
        .from('teams')
        .select('*')
        .in('id', [match.team_a_id, match.team_b_id]);
      
      if (teamsError) {
        return;
      }
      
      const teamA = teams?.find(t => t.id === match.team_a_id);
      const teamB = teams?.find(t => t.id === match.team_b_id);
      
      if (teamA || teamB) {
        setGame(prev => {
          if (!prev) return prev;
          const modality = prev.modality;
          return {
            ...prev,
            title: `${teamA?.name ?? prev.teamA.name} vs ${teamB?.name ?? prev.teamB.name}`,
            teamA: teamA ? {
              name: teamA.name,
              players: buildPlayersFromTeam(teamA, modality)
            } : prev.teamA,
            teamB: teamB ? {
              name: teamB.name,
              players: buildPlayersFromTeam(teamB, modality)
            } : prev.teamB,
          };
        });
      }
    } catch (error) {
      console.error('Failed to refresh team names', error);
    }
  }, [gameId, game, isCasualMatch, isPublicCasual]);

  useEffect(() => {
    const foundGame = mockGames.find(g => g.id === gameId);
    if (foundGame) {
      setGame(foundGame);
      setGameHistory([]);
      setGameState(foundGame.gameState || createDefaultGameState(foundGame));
      setIsLoading(false);
      return;
    }

    const loadFromDB = async () => {
      if (!gameId) {
        console.error('gameId não encontrado nos parâmetros da rota');
        setIsLoading(false);
        toast({
          title: 'Erro',
          description: 'ID do jogo não encontrado na URL.',
          variant: 'destructive',
        });
        return;
      }
      setIsLoading(true);
      setGameHistory([]);

      const applyLocalFallback = () => {
        const storedGame = loadLocalGameConfig(gameId);
        const storedState = loadLocalMatchState(gameId);
        if (storedGame) {
          setGame(storedGame.game);
        }
        if (storedState) {
          setGameState(storedState.state);
        }
        return Boolean(storedGame || storedState);
      };

      try {
        if (isPublicCasual) {
          try {
            const { match } = await getBeachPublicMatch(gameId);
            const publicGame = beachPublicMatchToGame(match);
            setGame(publicGame);
            saveLocalGameConfig(publicGame);
            const resolvedState = resolvePublicGameState(match, publicGame);
            setGameState(resolvedState);
            saveLocalMatchState(resolvedState);
            setPublicClock(match);
            setUsingMatchStateFallback(false);
          } catch (error) {
            if (applyLocalFallback()) {
              showOfflineSyncNotice();
            } else {
              toast({
                title: 'Jogo não encontrado',
                description: error instanceof Error ? error.message : 'O jogo solicitado não foi encontrado.',
                variant: 'destructive',
              });
            }
          }
          setIsLoading(false);
          return;
        }

        // Primeiro, tentar carregar como casual match
        let isCasualMatch = false;
        if (user && gameId) {
          try {
            console.log('Tentando carregar como casual match:', gameId);
            const casualMatch = await getCasualMatch(gameId, user.id);
            if (casualMatch) {
              console.log('Casual match encontrado:', casualMatch.id);
              isCasualMatch = true;
              const game = casualMatchToGame(casualMatch);
              setGame(game);
              saveLocalGameConfig(game);

              try {
                console.log('Carregando estado do jogo casual...');
                const { state, usedFallback } = await loadMatchState(gameId, game, true);
                console.log('Estado carregado com sucesso');
                const storedState = loadLocalMatchState(gameId);
                const hasPendingStateSync = hasPendingOfflineOperation('saveMatchState');
                const resolvedState = hasPendingStateSync && storedState ? storedState.state : state;
                setGameState(resolvedState);
                saveLocalMatchState(resolvedState);
                setUsingMatchStateFallback(usedFallback);
                if (usedFallback) {
                  notifyFallbackActivated();
                } else {
                  fallbackWarningDisplayed.current = false;
                }
              } catch (stateError) {
                console.error('Erro ao carregar estado do jogo:', stateError);
                // Criar estado padrão mesmo com erro
                const defaultState = createDefaultGameState(game);
                setGameState(defaultState);
                saveLocalMatchState(defaultState);
                setUsingMatchStateFallback(false);
                toast({
                  title: 'Aviso',
                  description: 'Estado do jogo inicializado com valores padrão.',
                  variant: 'default',
                });
              }

              // Atualizar status se necessário
              if (casualMatch.status === 'scheduled') {
                try {
                  await updateCasualMatch(gameId, user.id, { status: 'in_progress' });
                } catch (error) {
                  if (isLikelyOfflineError(error)) {
                    enqueueOfflineOperation('updateCasualMatch', { matchId: gameId, values: { status: 'in_progress' } });
                    showOfflineSyncNotice();
                  } else {
                    console.error('Failed to update casual match record', error);
                  }
                }
              }

              setIsLoading(false);
              return;
            }
          } catch (error) {
            // Não é um casual match ou erro ao carregar, continuar para matches normais
            console.log('Not a casual match or error loading casual match:', error);
            // Não fazer setIsLoading(false) aqui, deixar o finally fazer
          }
        }

        // Se não for casual match, tentar carregar como match normal
        const { data: match, error: matchError } = await supabase
          .from('matches')
          .select('*')
          .eq('id', gameId)
          .single();
        if (matchError || !match) {
          if (isLikelyOfflineError(matchError) && applyLocalFallback()) {
            showOfflineSyncNotice();
            setIsLoading(false);
            return;
          }
          console.error('Match not found', matchError);
          setIsLoading(false);
          toast({
            title: 'Jogo não encontrado',
            description: 'O jogo solicitado não foi encontrado.',
            variant: 'destructive',
          });
          return;
        }

        const { data: teams } = await supabase
          .from('teams')
          .select('*')
          .in('id', [match.team_a_id, match.team_b_id]);
        const teamA = teams?.find(t => t.id === match.team_a_id);
        const teamB = teams?.find(t => t.id === match.team_b_id);
        const { data: tournament } = await supabase
          .from('tournaments')
          .select('has_statistics, modality')
          .eq('id', match.tournament_id)
          .maybeSingle();
        const hasStatistics = tournament?.has_statistics ?? true;
        const tournamentModality = tournament?.modality || match.modality || 'dupla';
        const pointsPerSet = parseNumberArray(match.points_per_set, [21, 21, 15]);
        const sideSwitchSum = parseNumberArray(match.side_switch_sum, [7, 7, 5]);
        const format = inferMatchFormat(match.best_of, pointsPerSet);

        const normalizedStatus = normalizeMatchStatus(match.status);
        const gameModality = parseGameModality(tournamentModality);
        const newGame: Game = {
          id: match.id,
          tournamentId: match.tournament_id,
          title: `${teamA?.name ?? 'Equipe A'} vs ${teamB?.name ?? 'Equipe B'}`,
          category: 'Misto',
          modality: gameModality,
          format,
          teamA: {
            name: teamA?.name || 'Equipe A',
            players: teamA ? buildPlayersFromTeam(teamA, gameModality) : [
              { name: 'A1', number: 1 },
              { name: 'A2', number: 2 },
            ],
          },
          teamB: {
            name: teamB?.name || 'Equipe B',
            players: teamB ? buildPlayersFromTeam(teamB, gameModality) : [
              { name: 'B1', number: 1 },
              { name: 'B2', number: 2 },
            ],
          },
          pointsPerSet,
          needTwoPointLead: true,
          directWinFormat: match.direct_win_format ?? false,
          sideSwitchSum,
          hasTechnicalTimeout: false,
          technicalTimeoutSum: 0,
          teamTimeoutsPerSet: 2,
          teamTimeoutDurationSec: 30,
          coinTossMode: 'initialThenAlternate',
          status:
            normalizedStatus === 'in_progress'
              ? 'em_andamento'
              : normalizedStatus === 'completed'
                ? 'finalizado'
                : 'agendado',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          hasStatistics,
        };
        setGame(newGame);
        saveLocalGameConfig(newGame);

        const { state, usedFallback } = await loadMatchState(match.id, newGame, false);
        const storedState = loadLocalMatchState(match.id);
        const hasPendingStateSync = hasPendingOfflineOperation('saveMatchState');
        const resolvedState = hasPendingStateSync && storedState ? storedState.state : state;
        setGameState(resolvedState);
        saveLocalMatchState(resolvedState);
        setUsingMatchStateFallback(usedFallback);
        if (usedFallback) {
          notifyFallbackActivated();
        } else {
          fallbackWarningDisplayed.current = false;
        }

        const updatePayload: TablesUpdate<'matches'> = {};
        if (match.status === 'scheduled') {
          updatePayload.status = 'in_progress';
        }
        if (!match.referee_id && user?.id) {
          updatePayload.referee_id = user.id;
        }
        if (Object.keys(updatePayload).length > 0) {
          try {
            const { error: updateError } = await supabase
              .from('matches')
              .update(updatePayload)
              .eq('id', match.id);
            if (updateError) {
              throw updateError;
            }
          } catch (error) {
            if (isLikelyOfflineError(error)) {
              enqueueOfflineOperation('updateMatch', { matchId: match.id, values: updatePayload });
              showOfflineSyncNotice();
            } else {
              console.error('Failed to update match record', error);
            }
          }
        }
      } catch (error) {
        if (isLikelyOfflineError(error) && applyLocalFallback()) {
          showOfflineSyncNotice();
          return;
        }
        console.error('Failed to load match data', error);
      } finally {
        setIsLoading(false);
      }
    };

    void loadFromDB();
  }, [gameId, notifyFallbackActivated, showOfflineSyncNotice, user?.id, isPublicCasual, toast]);

  useEffect(() => {
    if (!gameId || !game) return;

    // Determinar se é casual match (jogos avulsos não têm tournamentId)
    const isCasualMatch = !game.tournamentId || game.tournamentId === '';

    if (isPublicCasual) return;

    const unsubscribe = subscribeToMatchState(gameId, game, newState => {
      setGameState(snapshotState(newState));
    }, isCasualMatch);

    return () => {
      unsubscribe?.();
    };
  }, [gameId, game, snapshotState, usingMatchStateFallback, isPublicCasual]);

  useEffect(() => {
    if (game) {
      saveLocalGameConfig(game);
    }
  }, [game]);

  useEffect(() => {
    if (gameState) {
      saveLocalMatchState(gameState);
    }
  }, [gameState]);

  useEffect(() => {
    if (!gameState?.activeTimer) {
      setTimer(null);
      lastCompletedTimeoutId.current = null;
      return;
    }

    if (lastCompletedTimeoutId.current && lastCompletedTimeoutId.current !== gameState.activeTimer.id) {
      lastCompletedTimeoutId.current = null;
    }

    const updateTimer = () => {
      const remaining = calculateRemainingSeconds(gameState.activeTimer);
      setTimer(remaining);
      if (remaining === 0 && lastCompletedTimeoutId.current !== gameState.activeTimer?.id) {
        playAlert('timeout');
        void finalizeTimeout(gameState.activeTimer);
      }
    };

    updateTimer();
    const interval = setInterval(updateTimer, 1000);
    return () => clearInterval(interval);
  }, [finalizeTimeout, gameState?.activeTimer, playAlert]);

  useEffect(() => {
    if (timer !== null) {
      setShowPointCategories(null);
    }
  }, [timer]);

  useEffect(() => {
    return () => {
      clearCoinAnimations();
    };
  }, []);

  useEffect(() => {
    if (showSideSwitchAlert) {
      playAlert('sideSwitch');
    }
  }, [playAlert, showSideSwitchAlert]);

  // Verificação automática de finalização do jogo
  useEffect(() => {
    // Prevenir execução simultânea
    if (isAutoCheckingRef.current || isFinalizingRef.current) {
      return;
    }
    
    if (!game || !gameState || gameState.isGameEnded) {
      return;
    }

    const totalSets = game.pointsPerSet?.length ?? 3;
    const setsToWin = Math.ceil(totalSets / 2);
    const directWinFormat = game.directWinFormat ?? false;

    // Calcular sets ganhos baseado nos placares atuais
    let expectedSetsWonA = 0;
    let expectedSetsWonB = 0;
    
    for (let setIndex = 0; setIndex < totalSets; setIndex++) {
      const scoreA = gameState.scores.teamA[setIndex] ?? 0;
      const scoreB = gameState.scores.teamB[setIndex] ?? 0;
      const targetPoints = game.pointsPerSet?.[setIndex] ?? game.pointsPerSet?.[game.pointsPerSet.length - 1] ?? 21;

      // Verificar se o set já tem vencedor usando a mesma lógica de calculateSetWinner
      let setHasWinner = false;
      if (directWinFormat) {
        const secondToLastPoint = targetPoints - 1;
        const directWinTarget = targetPoints + 2;
        
        if (scoreA >= directWinTarget || scoreB >= directWinTarget) {
          setHasWinner = true;
        } else if (scoreA === secondToLastPoint && scoreB === secondToLastPoint) {
          setHasWinner = false;
        } else {
          const minScore = Math.min(scoreA, scoreB);
          const maxScore = Math.max(scoreA, scoreB);
          
          if (minScore >= secondToLastPoint && maxScore < directWinTarget) {
            setHasWinner = false;
          } else {
            const difference = Math.abs(scoreA - scoreB);
            setHasWinner = difference >= 2 && (scoreA >= targetPoints || scoreB >= targetPoints);
          }
        }
      } else {
        const difference = Math.abs(scoreA - scoreB);
        setHasWinner = difference >= 2 && (scoreA >= targetPoints || scoreB >= targetPoints);
      }
      
      if (setHasWinner && scoreA !== scoreB) {
        if (scoreA > scoreB) {
          expectedSetsWonA++;
        } else {
          expectedSetsWonB++;
        }
      }
    }

    // Verificar se há diferença entre o esperado e o atual
    const needsUpdate = 
      expectedSetsWonA !== gameState.setsWon.teamA || 
      expectedSetsWonB !== gameState.setsWon.teamB;
    
    // Verificar se o jogo deveria estar finalizado
    const shouldBeEnded = expectedSetsWonA >= setsToWin || expectedSetsWonB >= setsToWin;
    const needsEndUpdate = shouldBeEnded && !gameState.isGameEnded;
    
    // Só atualizar se realmente houver diferença
    if (!needsUpdate && !needsEndUpdate) {
      return;
    }
    
    // Marcar que estamos processando para evitar loops
    isAutoCheckingRef.current = true;
    isFinalizingRef.current = true;
    
    const updatedState: GameState = {
      ...gameState,
      setsWon: {
        teamA: expectedSetsWonA,
        teamB: expectedSetsWonB,
      },
      isGameEnded: shouldBeEnded,
    };

    // Atualizar o estado e o banco de dados
    void (async () => {
      try {
        await persistState(updatedState);
        if (needsEndUpdate && game.status !== 'finalizado') {
          // Marcar o jogo como finalizado no banco
          if (isPublicCasual) {
            setGame(prev => (prev ? { ...prev, status: 'finalizado' } : prev));
          } else if (isCasualMatch && user) {
            await updateCasualMatch(game.id, user.id, { status: 'completed' });
            setGame(prev => (prev ? { ...prev, status: 'finalizado' } : prev));
          } else {
            const { error: matchUpdateError } = await supabase
              .from('matches')
              .update(getCompletedMatchUpdatePayload())
              .eq('id', game.id);
            if (matchUpdateError) {
              throw matchUpdateError;
            }
            setGame(prev => (prev ? { ...prev, status: 'finalizado' } : prev));
          }
          toast({
            title: 'Jogo finalizado automaticamente',
            description: 'O sistema detectou que o jogo já havia terminado e foi marcado como finalizado.',
            variant: 'default',
          });
        }
      } catch (error) {
        console.error('[RefereeDesk] Erro ao atualizar estado do jogo:', error);
      } finally {
        isAutoCheckingRef.current = false;
        isFinalizingRef.current = false;
      }
    })();
  }, [game, gameState, getCompletedMatchUpdatePayload, isCasualMatch, isPublicCasual, user, persistState, toast]);

  useEffect(() => {
    if (!setConfigDialogOpen || !game || !gameState) {
      return;
    }

    setSetConfigStep(0);

    const buildTeamFormState = (
      team: 'A' | 'B',
      configTeam: SetConfiguration['teams']['teamA'] | SetConfiguration['teams']['teamB'] | undefined
    ) => {
      const defaultAssignment = getDefaultJerseyAssignment(team);
      const players = getPlayersByTeam(team);
      const playerCount = Math.max(players.length, getDefaultServiceOrder(team).length);
      const jerseyAssignment: Record<string, number | null> = {};
      const sourceAssignment = configTeam?.jerseyAssignment ?? defaultAssignment;
      for (let index = 1; index <= playerCount; index += 1) {
        const key = String(index);
        const rawValue = sourceAssignment?.[key];
        if (typeof rawValue === 'number') {
          jerseyAssignment[key] = rawValue;
        } else if (typeof rawValue === 'string') {
          const parsed = Number(rawValue);
          jerseyAssignment[key] = Number.isNaN(parsed) ? defaultAssignment[key] ?? index - 1 : parsed;
        } else {
          jerseyAssignment[key] = defaultAssignment[key] ?? index - 1;
        }
      }

      const fallbackOrder = getDefaultServiceOrder(team);
      const storedOrder = Array.isArray(configTeam?.serviceOrder) && configTeam.serviceOrder.length
        ? configTeam.serviceOrder.map(Number)
        : fallbackOrder;
      const normalizedOrder = [...storedOrder];
      fallbackOrder.forEach(number => {
        if (!normalizedOrder.includes(number)) {
          normalizedOrder.push(number);
        }
      });

      return {
        jerseyAssignment,
        serviceOrder: normalizedOrder.slice(0, playerCount),
      };
    };

    const previousConfiguredTeamA = previousSetConfig?.isConfigured ? previousSetConfig.teams.teamA : undefined;
    const previousConfiguredTeamB = previousSetConfig?.isConfigured ? previousSetConfig.teams.teamB : undefined;

    const nextFormState = {
      A: buildTeamFormState('A', currentSetConfig?.teams.teamA ?? previousConfiguredTeamA),
      B: buildTeamFormState('B', currentSetConfig?.teams.teamB ?? previousConfiguredTeamB),
    };
    setTeamSetupForm(nextFormState);

    const defaultFirstChoiceTeam = currentSetConfig?.isConfigured && currentSetConfig.firstChoiceTeam
      ? currentSetConfig.firstChoiceTeam
      : requiresCoinToss
        ? 'A'
        : previousCoinLoser ?? (previousCoinWinner === 'A' ? 'B' : 'A');

    if (requiresCoinToss) {
      const winner = currentSetConfig?.isConfigured ? currentSetConfig.coinToss?.winner ?? null : null;
      setCoinWinnerSelection(winner);
      setFirstChoiceTeamState(winner ?? defaultFirstChoiceTeam);
    } else {
      setCoinWinnerSelection(previousCoinWinner ?? null);
      setFirstChoiceTeamState(defaultFirstChoiceTeam);
    }

    const initialFirstChoiceOption = currentSetConfig?.isConfigured
      ? currentSetConfig.firstChoiceOption
      : 'serve';
    setFirstChoiceOption(initialFirstChoiceOption);

    if (initialFirstChoiceOption === 'side') {
      const decision =
        currentSetConfig?.isConfigured && (currentSetConfig.secondChoiceOption === 'serve' || currentSetConfig.secondChoiceOption === 'receive')
          ? (currentSetConfig.secondChoiceOption as 'serve' | 'receive')
          : null;
      setSecondChoiceServeDecision(decision);
    } else {
      setSecondChoiceServeDecision(null);
    }

    const initialSideSelections: { A: CourtSide | null; B: CourtSide | null } = { A: null, B: null };
    if (currentSetConfig?.isConfigured && currentSetConfig.sideChoiceTeam && currentSetConfig.sideSelection) {
      initialSideSelections[currentSetConfig.sideChoiceTeam] = currentSetConfig.sideSelection;
    }
    setSideSelections(initialSideSelections);
  }, [
    setConfigDialogOpen,
    game,
    gameState,
    currentSetConfig,
    previousSetConfig,
    requiresCoinToss,
    previousCoinLoser,
    previousCoinWinner,
    getDefaultJerseyAssignment,
    getPlayersByTeam,
    getDefaultServiceOrder,
  ]);

  const addPoint = async (team: 'A' | 'B', category?: PointCategory, options?: { bypassConfirmation?: boolean }) => {
    if (!gameState || !game || timer !== null || isSyncing) return;
    if (isFinalizingRef.current) return;
    if (!isCurrentSetConfigured) {
      toast({
        title: 'Configuração pendente',
        description: 'Defina o início do set antes de registrar pontos.',
        variant: 'destructive',
      });
      return;
    }
    if (gameState.isGameEnded) {
      toast({
        title: 'Partida já finalizada',
        description: 'Não é possível adicionar pontos após o término do jogo.',
        variant: 'destructive',
      });
      return;
    }

    const hypotheticalSetIndex = Math.max(gameState.currentSet - 1, 0);
    const currentScoreA = gameState.scores.teamA[hypotheticalSetIndex] ?? 0;
    const currentScoreB = gameState.scores.teamB[hypotheticalSetIndex] ?? 0;
    const prospectiveWinnerScore = team === 'A' ? currentScoreA + 1 : currentScoreB + 1;
    const prospectiveOpponentScore = team === 'A' ? currentScoreB : currentScoreA;
    const targetPoints =
      game.pointsPerSet?.[hypotheticalSetIndex] ??
      game.pointsPerSet?.[game.pointsPerSet.length - 1] ??
      21;
    const directWinFormat = game.directWinFormat ?? false;
    
    let wouldFinishSet = false;
    
    if (directWinFormat) {
      // Formato "vai a 3 direto"
      const secondToLastPoint = targetPoints - 1;
      const directWinTarget = targetPoints + 2; // +3 pontos (23 para 21, 17 para 15, etc)
      
      // Se ambas equipes chegaram no penúltimo ponto empatadas (20x20, 14x14, etc)
      if (currentScoreA === secondToLastPoint && currentScoreB === secondToLastPoint) {
        // Set termina quando uma equipe chega em +3 pontos (23, 17, etc)
        wouldFinishSet = prospectiveWinnerScore >= directWinTarget;
      } else {
        // Verificar se já entrou no modo "vai a 3 direto"
        // Isso acontece quando ambas chegaram em 20x20 e uma já passou
        const minCurrentScore = Math.min(currentScoreA, currentScoreB);
        const maxCurrentScore = Math.max(currentScoreA, currentScoreB);
        
        // Se ambas estão no penúltimo ponto ou acima, e nenhuma chegou em +3, está no modo "vai a 3"
        if (minCurrentScore >= secondToLastPoint && maxCurrentScore < directWinTarget) {
          // Set só termina quando uma equipe chega em +3 pontos
          wouldFinishSet = prospectiveWinnerScore >= directWinTarget || prospectiveOpponentScore >= directWinTarget;
        } else {
          // Caso contrário, mantém lógica tradicional
          const minimumLead = game.needTwoPointLead ? 2 : 1;
          wouldFinishSet =
            prospectiveWinnerScore >= targetPoints &&
            prospectiveWinnerScore - prospectiveOpponentScore >= minimumLead;
        }
      }
    } else {
      // Formato tradicional "vai a 2"
      const minimumLead = game.needTwoPointLead ? 2 : 1;
      wouldFinishSet =
        prospectiveWinnerScore >= targetPoints &&
        prospectiveWinnerScore - prospectiveOpponentScore >= minimumLead;
    }

    if (wouldFinishSet && !options?.bypassConfirmation) {
      const winnerKey = team === 'A' ? 'teamA' : 'teamB';
      const updatedSetsWon = {
        teamA: gameState.setsWon.teamA + (winnerKey === 'teamA' ? 1 : 0),
        teamB: gameState.setsWon.teamB + (winnerKey === 'teamB' ? 1 : 0),
      };
      const totalSets = game.pointsPerSet?.length ?? gameState.scores.teamA.length;
      const setsToWin = Math.ceil(totalSets / 2);
      const wouldFinishMatch = updatedSetsWon[winnerKey] >= setsToWin;

      const confirmationMessage = wouldFinishMatch
        ? 'Este ponto finaliza o set e a partida. Tem certeza de que deseja prosseguir?'
        : 'Este ponto finaliza o set. Tem certeza de que deseja prosseguir?';
      setPointConfirmation({
        team,
        category,
        message: confirmationMessage,
      });
      return;
    }

    const previousState = snapshotState(gameState);
    setGameHistory(prev => [...prev, previousState]);

    const currentSet = previousState.currentSet - 1;
    const updatedScores = {
      teamA: [...previousState.scores.teamA],
      teamB: [...previousState.scores.teamB],
    };

    if (team === 'A') {
      updatedScores.teamA[currentSet]++;
    } else {
      updatedScores.teamB[currentSet]++;
    }

    const updatedState: GameState = {
      ...previousState,
      scores: updatedScores,
      serviceOrders: {
        teamA: [...previousState.serviceOrders.teamA],
        teamB: [...previousState.serviceOrders.teamB],
      },
      nextServerIndex: { ...previousState.nextServerIndex },
    };

    if (previousState.possession !== team) {
      const serviceKey: 'teamA' | 'teamB' = team === 'A' ? 'teamA' : 'teamB';
      const order = updatedState.serviceOrders[serviceKey]?.length
        ? updatedState.serviceOrders[serviceKey]
        : getDefaultServiceOrder(team);
      if (!updatedState.serviceOrders[serviceKey]?.length) {
        updatedState.serviceOrders[serviceKey] = order;
      }

      const rotationIndex = updatedState.nextServerIndex[serviceKey] ?? 0;
      const normalizedIndex = order.length > 0 ? rotationIndex % order.length : 0;
      updatedState.currentServerTeam = team;
      updatedState.currentServerPlayer = order[normalizedIndex] ?? 1;
      updatedState.possession = team;
      updatedState.nextServerIndex[serviceKey] = order.length > 0 ? (normalizedIndex + 1) % order.length : 0;
    } else {
      updatedState.possession = team;
    }

    const totalPoints = updatedScores.teamA[currentSet] + updatedScores.teamB[currentSet];
    const sideSwitchSum = game.sideSwitchSum[currentSet] ?? 0;
    const shouldSwitch = sideSwitchSum > 0 && totalPoints > 0 && totalPoints % sideSwitchSum === 0;

    if (shouldSwitch) {
      setShowSideSwitchAlert(true);
      setTimeout(() => setShowSideSwitchAlert(false), 3000);
      updatedState.leftIsTeamA = !previousState.leftIsTeamA;
      updatedState.sidesSwitched = previousState.sidesSwitched.map((count, index) =>
        index === currentSet ? count + 1 : count
      );
    }

    const targetPointsForCurrentSet =
      game.pointsPerSet?.[currentSet] ??
      game.pointsPerSet?.[game.pointsPerSet.length - 1] ??
      21;
    const winnerKey: 'teamA' | 'teamB' = team === 'A' ? 'teamA' : 'teamB';
    const opponentKey: 'teamA' | 'teamB' = team === 'A' ? 'teamB' : 'teamA';
    const winnerScore = updatedScores[winnerKey][currentSet];
    const opponentScore = updatedScores[opponentKey][currentSet];
    
    let setWon = false;
    if (directWinFormat) {
      // Formato "vai a 3 direto"
      const secondToLastPoint = targetPointsForCurrentSet - 1;
      const directWinTarget = targetPointsForCurrentSet + 2; // +3 pontos (23 para 21, 17 para 15, etc)
      
      // Verificar se uma equipe já chegou em +3 pontos (23, 17, etc)
      if (winnerScore >= directWinTarget || opponentScore >= directWinTarget) {
        // Se qualquer equipe chegou em +3, o set terminou
        // A equipe com mais pontos venceu
        setWon = winnerScore > opponentScore;
      } else {
        // Verificar se ambas estavam no penúltimo ponto antes deste ponto (20x20, 14x14, etc)
        const previousWinnerScore = winnerScore - 1;
        const previousOpponentScore = opponentScore;
        
        // Se ambas chegaram no penúltimo ponto empatadas, entrou no modo "vai a 3 direto"
        const enteredDirectWinMode = previousWinnerScore === secondToLastPoint && previousOpponentScore === secondToLastPoint;
        
        // Se já entrou no modo "vai a 3 direto", o set só termina quando uma equipe chega em +3 pontos
        if (enteredDirectWinMode) {
          // Ainda não terminou, precisa ir até +3
          setWon = false;
        } else {
          // Verificar se ainda está no modo "vai a 3 direto" (uma equipe >= 20 e outra >= 20, mas nenhuma chegou em +3)
          const minScore = Math.min(winnerScore, opponentScore);
          const maxScore = Math.max(winnerScore, opponentScore);
          
          // Se ambas estão no penúltimo ponto ou acima, e nenhuma chegou em +3, está no modo "vai a 3"
          if (minScore >= secondToLastPoint && maxScore < directWinTarget) {
            setWon = false; // Ainda não terminou, precisa ir até +3
          } else {
            // Caso contrário, mantém lógica tradicional
            const minimumLead = game.needTwoPointLead ? 2 : 1;
            setWon = winnerScore >= targetPointsForCurrentSet && winnerScore - opponentScore >= minimumLead;
          }
        }
      }
    } else {
      // Formato tradicional "vai a 2"
      const minimumLead = game.needTwoPointLead ? 2 : 1;
      setWon = winnerScore >= targetPointsForCurrentSet && winnerScore - opponentScore >= minimumLead;
    }

    const eventsToLog: Array<Parameters<typeof logMatchEvent>[0]> = [
      {
        eventType: 'POINT_ADDED',
        team,
        pointCategory: category,
        metadata: {
          scoreA: updatedScores.teamA[currentSet],
          scoreB: updatedScores.teamB[currentSet],
          setNumber: previousState.currentSet,
        },
      },
    ];

    let shouldOpenNextSetConfig = false;
    let shouldUpdateMatchRecord = false;
    if (setWon) {
      const updatedSetsWon = {
        teamA: previousState.setsWon.teamA + (team === 'A' ? 1 : 0),
        teamB: previousState.setsWon.teamB + (team === 'B' ? 1 : 0),
      };
      updatedState.setsWon = updatedSetsWon;
      updatedState.activeTimer = null;

      const setNumber = previousState.currentSet;
      eventsToLog.push({
        eventType: 'SET_COMPLETED',
        team,
        setNumber,
        metadata: {
          scoreA: updatedScores.teamA[currentSet],
          scoreB: updatedScores.teamB[currentSet],
        },
      });

      const totalSets = game.pointsPerSet?.length ?? updatedScores.teamA.length;
      const setsToWin = Math.ceil(totalSets / 2);
      const hasWonMatch = updatedSetsWon[winnerKey] >= setsToWin;

      if (hasWonMatch) {
        updatedState.isGameEnded = true;
        eventsToLog.push({
          eventType: 'MATCH_COMPLETED',
          team,
          setNumber,
          metadata: {
            finalSets: updatedSetsWon,
            finalScores: updatedState.scores,
          },
        });
        shouldUpdateMatchRecord = true;
      } else {
        shouldOpenNextSetConfig = true;
        updatedState.currentSet = previousState.currentSet + 1;
        updatedState.currentServerPlayer = 1;
        updatedState.currentServerTeam = 'A';
        updatedState.possession = 'A';
        updatedState.serviceOrders = {
          teamA: getDefaultServiceOrder('A'),
          teamB: getDefaultServiceOrder('B'),
        };
        updatedState.nextServerIndex = { teamA: 0, teamB: 0 };

        const nextSetIndex = previousState.currentSet;
        const defaultConfigurations = createDefaultGameState(game).setConfigurations;
        if (defaultConfigurations[nextSetIndex]) {
          updatedState.setConfigurations = previousState.setConfigurations.map((config, index) =>
            index === nextSetIndex ? defaultConfigurations[nextSetIndex] : config
          );
        }
      }
    }

    try {
      await persistState(updatedState);
      for (const event of eventsToLog) {
        await logMatchEvent(event);
      }

      if (shouldUpdateMatchRecord && game.status !== 'finalizado') {
        isFinalizingRef.current = true;
        try {
          if (isPublicCasual) {
            // status completed já vai no game_state da VPS
          } else if (isCasualMatch && user) {
            await updateCasualMatch(game.id, user.id, { status: 'completed' });
          } else {
          const { error: matchUpdateError } = await supabase
            .from('matches')
            .update(getCompletedMatchUpdatePayload())
            .eq('id', game.id);
          if (matchUpdateError) {
            throw matchUpdateError;
            }
          }
          if (!isPublicCasual && !isCasualMatch && game.tournamentId) {
            void onMatchCompleted(game.tournamentId);
          }
        } catch (error) {
          if (isLikelyOfflineError(error)) {
            if (isPublicCasual) {
              showOfflineSyncNotice();
            } else if (isCasualMatch) {
              enqueueOfflineOperation('updateCasualMatch', { matchId: game.id, values: { status: 'completed' } });
            } else {
            enqueueOfflineOperation('updateMatch', {
              matchId: game.id,
              values: getCompletedMatchUpdatePayload(),
            });
            }
            showOfflineSyncNotice();
          } else {
            console.error('Failed to finalize match record', error);
          }
        }
        setGame(prev => (prev ? { ...prev, status: 'finalizado' } : prev));
        isFinalizingRef.current = false;
      }

      if (shouldOpenNextSetConfig) {
        setSetConfigDialogOpen(true);
      }
    } catch (error) {
      setGameHistory(prev => prev.slice(0, -1));
      isFinalizingRef.current = false;
    }

    setShowPointCategories(null);
  };

  const handlePointConfirmation = async () => {
    if (!pointConfirmation) return;
    const { team, category } = pointConfirmation;
    setPointConfirmation(null);
    await addPoint(team, category, { bypassConfirmation: true });
  };

  const handleCategorySelection = (team: 'A' | 'B', category: string) => {
    void addPoint(team, category as PointCategory);
  };

  const switchServerTeam = async () => {
    if (!gameState || isSyncing || gameState.isGameEnded) return;
    if (!isCurrentSetConfigured) {
      toast({
        title: 'Configuração pendente',
        description: 'Defina o início do set antes de ajustar a posse.',
        variant: 'destructive',
      });
      return;
    }

    const previousState = snapshotState(gameState);
    setGameHistory(prev => [...prev, previousState]);

    const newTeam: 'A' | 'B' = previousState.currentServerTeam === 'A' ? 'B' : 'A';
    const serviceKey: 'teamA' | 'teamB' = newTeam === 'A' ? 'teamA' : 'teamB';
    const order = previousState.serviceOrders[serviceKey]?.length
      ? previousState.serviceOrders[serviceKey]
      : getDefaultServiceOrder(newTeam);
    const rotationIndex = previousState.nextServerIndex[serviceKey] ?? 0;
    const normalizedIndex = order.length > 0 ? rotationIndex % order.length : 0;
    const nextServerPlayer = order[normalizedIndex] ?? 1;

    const updatedState: GameState = {
      ...previousState,
      currentServerTeam: newTeam,
      currentServerPlayer: nextServerPlayer,
      serviceOrders: {
        teamA: [...previousState.serviceOrders.teamA],
        teamB: [...previousState.serviceOrders.teamB],
      },
      nextServerIndex: {
        ...previousState.nextServerIndex,
        [serviceKey]: order.length > 0 ? (normalizedIndex + 1) % order.length : 0,
      },
      possession: newTeam,
    };

    if (!updatedState.serviceOrders[serviceKey]?.length) {
      updatedState.serviceOrders[serviceKey] = order;
    }

    try {
      await persistState(updatedState);
      await logMatchEvent({
        eventType: 'SERVER_SWITCH',
        team: updatedState.currentServerTeam,
      });
    } catch (error) {
      setGameHistory(prev => prev.slice(0, -1));
    }
  };

  const changeCurrentServer = async () => {
    if (!gameState || !game || isSyncing || gameState.isGameEnded) return;
    if (!isCurrentSetConfigured) {
      toast({
        title: 'Configuração pendente',
        description: 'Defina o início do set antes de alternar o sacador.',
        variant: 'destructive',
      });
      return;
    }

    const previousState = snapshotState(gameState);
    setGameHistory(prev => [...prev, previousState]);

    const team = previousState.currentServerTeam;
    const serviceKey: 'teamA' | 'teamB' = team === 'A' ? 'teamA' : 'teamB';
    const order = previousState.serviceOrders[serviceKey]?.length
      ? previousState.serviceOrders[serviceKey]
      : getDefaultServiceOrder(team);
    const currentIndex = order.findIndex(value => value === previousState.currentServerPlayer);
    const nextIndex = order.length > 0 ? (currentIndex === -1 ? 0 : (currentIndex + 1) % order.length) : 0;
    const nextPlayer = order[nextIndex] ?? previousState.currentServerPlayer;

    const updatedState: GameState = {
      ...previousState,
      currentServerPlayer: nextPlayer,
      serviceOrders: {
        teamA: [...previousState.serviceOrders.teamA],
        teamB: [...previousState.serviceOrders.teamB],
      },
      nextServerIndex: {
        ...previousState.nextServerIndex,
        [serviceKey]: order.length > 0 ? (nextIndex + 1) % order.length : 0,
      },
    };

    if (!updatedState.serviceOrders[serviceKey]?.length) {
      updatedState.serviceOrders[serviceKey] = order;
    }

    try {
      await persistState(updatedState);
      await logMatchEvent({
        eventType: 'SERVER_PLAYER_ROTATION',
        team: updatedState.currentServerTeam,
        metadata: { player: nextPlayer },
      });
    } catch (error) {
      setGameHistory(prev => prev.slice(0, -1));
    }
  };

  const switchCourtSides = async () => {
    if (!gameState || isSyncing || gameState.isGameEnded) return;

    const previousState = snapshotState(gameState);
    setGameHistory(prev => [...prev, previousState]);

    // Troca apenas o lado visual, sem afetar a contagem de trocas
    const updatedState: GameState = {
      ...previousState,
      leftIsTeamA: !previousState.leftIsTeamA,
      // Não modifica sidesSwitched - apenas troca visual
    };

    try {
      await persistState(updatedState);
      await logMatchEvent({
        eventType: 'COURT_SIDE_SWAP',
        description: 'Troca visual de lado da quadra (sem afetar contagem)',
      });
    } catch (error) {
      setGameHistory(prev => prev.slice(0, -1));
    }
  };

  const applySetConfiguration = async () => {
    if (!gameState || !game || !isSetConfigurationValid || isApplyingSetConfig) {
      return;
    }

    setIsApplyingSetConfig(true);

    // Função auxiliar para fazer retry com delay
    const retryWithDelay = async <T,>(
      fn: () => Promise<T>,
      maxRetries: number = 3,
      delayMs: number = 3000
    ): Promise<T> => {
      let lastError: Error | unknown;
      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
          return await fn();
        } catch (error) {
          lastError = error;
          if (attempt < maxRetries) {
            // Aguardar antes de tentar novamente
            await new Promise(resolve => setTimeout(resolve, delayMs));
          }
        }
      }
      throw lastError;
    };

    const previousState = snapshotState(gameState);
    setGameHistory(prev => [...prev, previousState]);

    const firstTeam = firstChoiceTeamState;
    const secondTeam = firstTeam === 'A' ? 'B' : 'A';
    const sideTeam = firstChoiceOption === 'side' ? firstTeam : secondTeam;
    const sideSelection = sideSelections[sideTeam];
    const secondChoiceOption: CoinChoice =
      firstChoiceOption === 'side'
        ? (secondChoiceServeDecision ?? 'serve')
        : 'side';

    const normalizeJerseyAssignment = (team: 'A' | 'B') => {
      const defaultAssignment = getDefaultJerseyAssignment(team);
      const players = getPlayersByTeam(team);
      const playerCount = Math.max(players.length, getDefaultServiceOrder(team).length);
      const assignment: Record<string, number> = {};
      for (let index = 1; index <= playerCount; index += 1) {
        const key = String(index);
        const value = teamSetupForm[team].jerseyAssignment[key];
        const fallback = defaultAssignment[key] ?? index - 1;
        assignment[key] = typeof value === 'number' && !Number.isNaN(value) ? value : fallback;
      }
      return assignment;
    };

    const normalizeServiceOrder = (team: 'A' | 'B') => {
      const defaultOrder = getDefaultServiceOrder(team);
      const source = teamSetupForm[team].serviceOrder.length
        ? [...teamSetupForm[team].serviceOrder]
        : [...defaultOrder];
      defaultOrder.forEach(num => {
        if (!source.includes(num)) {
          source.push(num);
        }
      });
      return source.slice(0, defaultOrder.length);
    };

    const serviceOrderA = normalizeServiceOrder('A');
    const serviceOrderB = normalizeServiceOrder('B');

    const startingServerTeam: 'A' | 'B' =
      firstChoiceOption === 'serve'
        ? firstTeam
        : firstChoiceOption === 'receive'
          ? secondTeam
          : secondChoiceOption === 'serve'
            ? secondTeam
            : firstTeam;

    const startingServerPlayer = (startingServerTeam === 'A' ? serviceOrderA : serviceOrderB)[0] ?? 1;
    const receivingTeam = startingServerTeam === 'A' ? 'B' : 'A';

    const coinWinner = requiresCoinToss
      ? coinWinnerSelection ?? firstTeam
      : previousCoinWinner ?? (firstTeam === 'A' ? 'B' : 'A');
    const coinLoser = requiresCoinToss
      ? (coinWinner === 'A' ? 'B' : 'A')
      : previousCoinLoser ?? (coinWinner === 'A' ? 'B' : 'A');

    const nextServerIndex = {
      teamA: startingServerTeam === 'A' && serviceOrderA.length > 1 ? 1 % serviceOrderA.length : 0,
      teamB: startingServerTeam === 'B' && serviceOrderB.length > 1 ? 1 % serviceOrderB.length : 0,
    };

    let leftIsTeamA = previousState.leftIsTeamA;
    if (sideSelection) {
      if (sideTeam === 'A') {
        leftIsTeamA = sideSelection === 'left';
      } else {
        leftIsTeamA = sideSelection !== 'left';
      }
    }

    const updatedConfigurations = previousState.setConfigurations.map((config, index) => {
      if (index !== currentSetIndex) {
        return config;
      }
      return {
        setNumber: currentSetNumber,
        isConfigured: true,
        firstChoiceTeam: firstTeam,
        firstChoiceOption,
        firstChoiceSide: firstChoiceOption === 'side' ? sideSelections[firstTeam] ?? undefined : undefined,
        secondChoiceOption,
        secondChoiceSide: secondChoiceOption === 'side' ? sideSelections[secondTeam] ?? undefined : undefined,
        sideChoiceTeam: sideTeam,
        sideSelection: sideSelection ?? 'left',
        startingServerTeam,
        startingReceiverTeam: receivingTeam as 'A' | 'B',
        startingServerPlayer,
        coinToss: {
          performed: requiresCoinToss,
          winner: coinWinner,
          loser: coinLoser,
        },
        teams: {
          teamA: {
            jerseyAssignment: normalizeJerseyAssignment('A'),
            serviceOrder: serviceOrderA,
          },
          teamB: {
            jerseyAssignment: normalizeJerseyAssignment('B'),
            serviceOrder: serviceOrderB,
          },
        },
      };
    });

    const updatedState: GameState = {
      ...previousState,
      currentServerTeam: startingServerTeam,
      currentServerPlayer: startingServerPlayer,
      possession: startingServerTeam,
      leftIsTeamA,
      serviceOrders: {
        teamA: serviceOrderA,
        teamB: serviceOrderB,
      },
      nextServerIndex,
      setConfigurations: updatedConfigurations,
    };

    try {
      // Tentar aplicar com retry (3 tentativas, 3 segundos entre cada)
      await retryWithDelay(async () => {
      await persistState(updatedState);
      await logMatchEvent({
        eventType: 'SET_CONFIGURATION_APPLIED',
        setNumber: currentSetNumber,
        metadata: {
          startingServerTeam,
          startingServerPlayer,
          sideChoiceTeam: sideTeam,
          sideSelection: sideSelection ?? 'left',
          coinToss: {
            performed: requiresCoinToss,
            winner: coinWinner,
            loser: coinLoser,
          },
        },
      });
      await ensureMatchInProgress();
      }, 3, 3000);

      // Sucesso - fechar o modal e resetar o step
      setSetConfigDialogOpen(false);
      setSetConfigStep(0);
    } catch (error) {
      // Em caso de erro, manter o modal aberto e não resetar as seleções
      setGameHistory(prev => prev.slice(0, -1));
      toast({
        title: 'Erro ao aplicar configuração',
        description: error instanceof Error 
          ? `Não foi possível salvar após 3 tentativas: ${error.message}` 
          : 'Não foi possível salvar a configuração do set após 3 tentativas. Verifique sua conexão com a internet.',
        variant: 'destructive',
      });
      // Não fechar o modal e não resetar o step - manter tudo como estava
    } finally {
      setIsApplyingSetConfig(false);
    }
  };

  const undoLastAction = async () => {
    if (gameHistory.length === 0 || !gameState) return;

    const lastState = gameHistory[gameHistory.length - 1];
    setGameHistory(prev => prev.slice(0, -1));

    try {
      await persistState(lastState);
      await logMatchEvent({
        eventType: 'POINT_UNDONE',
        metadata: {
          reason: 'undo',
          restoredScores: lastState.scores,
          restoredSets: lastState.setsWon,
        },
        setNumber: lastState.currentSet,
      });
    } catch (error) {
      // Re-queue the state so the user can retry
      setGameHistory(prev => [...prev, lastState]);
    }
  };

  const clearCoinAnimations = () => {
    if (flipIntervalRef.current) {
      clearInterval(flipIntervalRef.current);
      flipIntervalRef.current = null;
    }
    if (flipTimeoutRef.current) {
      clearTimeout(flipTimeoutRef.current);
      flipTimeoutRef.current = null;
    }
  };

  const resetCoinState = () => {
    clearCoinAnimations();
    setCoinResult(null);
    setIsFlippingCoin(false);
  };

  const handleCoinFlip = () => {
    setIsFlippingCoin(true);
    setCoinResult(null);

    clearCoinAnimations();

    const interval = setInterval(() => {
      setCoinResult(prev => (prev === 'heads' ? 'tails' : 'heads'));
    }, 150);

    flipIntervalRef.current = interval;

    const timeout = setTimeout(() => {
      const finalResult: CoinSide = Math.random() < 0.5 ? 'heads' : 'tails';
      setCoinResult(finalResult);
      setIsFlippingCoin(false);
      clearCoinAnimations();
    }, 1500);

    flipTimeoutRef.current = timeout;
  };

  const startTimeout = async (type: 'team' | 'technical' | 'medical', team?: 'A' | 'B') => {
    if (!gameState || !game || isSyncing) return;
    if (!isCurrentSetConfigured) {
      toast({
        title: 'Configuração pendente',
        description: 'Defina o início do set antes de controlar tempos.',
        variant: 'destructive',
      });
      return;
    }
    if (gameState.isGameEnded) {
      toast({
        title: 'Partida finalizada',
        description: 'Não é possível iniciar tempos após o fim do jogo.',
        variant: 'destructive',
      });
      return;
    }
    if (gameState.activeTimer) {
      toast({
        title: 'Já existe um tempo em andamento',
        description: 'Finalize o tempo atual antes de iniciar outro.',
        variant: 'destructive',
      });
      return;
    }

    const currentSetIndex = Math.max(gameState.currentSet - 1, 0);

    if (type === 'team' && team) {
      const key: 'teamA' | 'teamB' = team === 'A' ? 'teamA' : 'teamB';
      const usedTimeouts = gameState.timeoutsUsed[key]?.[currentSetIndex] ?? 0;
      if (usedTimeouts >= game.teamTimeoutsPerSet) {
        toast({
          title: 'Limite de timeouts atingido',
          description: `A equipe ${team === 'A' ? game.teamA.name : game.teamB.name} já utilizou todos os timeouts deste set.`,
          variant: 'destructive',
        });
        return;
      }
    }

    if (type === 'technical' && gameState.technicalTimeoutUsed[currentSetIndex]) {
      toast({
        title: 'Tempo técnico já utilizado',
        description: 'Este set já teve um tempo técnico registrado.',
        variant: 'destructive',
      });
      return;
    }

    const duration =
      type === 'medical'
        ? 300
        : type === 'team'
          ? game.teamTimeoutDurationSec ?? 30
          : 60;
    const timerType: Timer['type'] =
      type === 'team' ? 'TIMEOUT_TEAM' : type === 'technical' ? 'TIMEOUT_TECHNICAL' : 'MEDICAL';

    const startedAt = new Date().toISOString();

    let timeoutRecord: { id: string; started_at: string } | null = null;
    if (isPublicCasual) {
      const fallbackId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `timeout-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      timeoutRecord = { id: fallbackId, started_at: startedAt };
    } else {
    try {
      const timeoutPayload: TablesInsert<'match_timeouts'> = {
        match_id: isCasualMatch ? null : game.id,
        casual_match_id: isCasualMatch ? game.id : null,
          set_number: gameState.currentSet,
          team: team ?? null,
          timeout_type: type,
          duration_seconds: duration,
          started_at: startedAt,
      };
      const { data, error } = await supabase
        .from('match_timeouts')
        .insert(timeoutPayload)
        .select('id, started_at')
        .single();
      if (error || !data) {
        throw error ?? new Error('Falha ao registrar timeout');
      }
      timeoutRecord = data;
    } catch (error) {
      if (isLikelyOfflineError(error)) {
        const fallbackId =
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `timeout-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const queuedPayload: TablesInsert<'match_timeouts'> = {
          id: fallbackId,
          match_id: isCasualMatch ? null : game.id,
          casual_match_id: isCasualMatch ? game.id : null,
          set_number: gameState.currentSet,
          team: team ?? null,
          timeout_type: type,
          duration_seconds: duration,
          started_at: startedAt,
        };
        timeoutRecord = { id: fallbackId, started_at: startedAt };
        enqueueOfflineOperation('createTimeout', queuedPayload);
        showOfflineSyncNotice();
      } else {
        console.error('Failed to start timeout', error);
        toast({
          title: 'Erro ao iniciar tempo',
          description: error instanceof Error ? error.message : 'Erro desconhecido ao iniciar o tempo.',
          variant: 'destructive',
        });
        return;
      }
    }
    }

    if (!timeoutRecord) return;

    lastCompletedTimeoutId.current = null;

    const previousState = snapshotState(gameState);
    setGameHistory(prev => [...prev, previousState]);

    const timerObject = buildTimer({
      id: timeoutRecord.id,
      type: timerType,
      startedAt: timeoutRecord.started_at,
      durationSec: duration,
      team,
    });

    const updatedState: GameState = {
      ...previousState,
      activeTimer: timerObject,
    };

    if (type === 'team' && team) {
      const key: 'teamA' | 'teamB' = team === 'A' ? 'teamA' : 'teamB';
      updatedState.timeoutsUsed = {
        teamA: [...previousState.timeoutsUsed.teamA],
        teamB: [...previousState.timeoutsUsed.teamB],
      };
      updatedState.timeoutsUsed[key][previousState.currentSet - 1] += 1;
    }

    if (type === 'technical') {
      updatedState.technicalTimeoutUsed = previousState.technicalTimeoutUsed.map((used, index) =>
        index === previousState.currentSet - 1 ? true : used
      );
    }

    try {
      await persistState(updatedState);
      await logMatchEvent({
        eventType: 'TIMEOUT_STARTED',
        team,
        metadata: {
          type: timerType,
          durationSec: duration,
        },
      });
    } catch (error) {
      setGameHistory(prev => prev.slice(0, -1));
      if (!isPublicCasual) {
      await supabase
        .from('match_timeouts')
        .update({ ended_at: new Date().toISOString() })
        .eq('id', timeoutRecord.id);
      }
    }
  };

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  const coinStatusMessage = useMemo(() => {
    if (isFlippingCoin) return 'Sorteando bola...';
    if (coinResultLabel) return `Resultado: ${coinResultLabel}`;
    return 'Toque em "Sortear Bola" para iniciar.';
  }, [coinResultLabel, isFlippingCoin]);

  if (!game || !gameState) {
    if (isLoading) {
      return (
        <div className="min-h-screen bg-gradient-ocean flex items-center justify-center text-white">
          <p className="text-xl text-white/80">Carregando dados do jogo...</p>
        </div>
      );
    }

    return (
      <div className="min-h-screen bg-gradient-ocean flex items-center justify-center text-white">
        <p className="text-xl text-white/80">Jogo não encontrado</p>
      </div>
    );
  }

  const activeSetIndex = Math.max(0, Math.min(currentSetIndex, gameState.scores.teamA.length - 1));
  const scoreA = gameState.scores.teamA[activeSetIndex] ?? 0;
  const scoreB = gameState.scores.teamB[activeSetIndex] ?? 0;
  const leftTeam = gameState.leftIsTeamA ? 'A' : 'B';
  const rightTeam = gameState.leftIsTeamA ? 'B' : 'A';
  const leftTeamName = leftTeam === 'A' ? game.teamA.name : game.teamB.name;
  const rightTeamName = rightTeam === 'A' ? game.teamA.name : game.teamB.name;
  const leftTeamScores = leftTeam === 'A' ? gameState.scores.teamA : gameState.scores.teamB;
  const rightTeamScores = rightTeam === 'A' ? gameState.scores.teamA : gameState.scores.teamB;
  const serverTeamName = isCurrentSetConfigured
    ? gameState.currentServerTeam === 'A'
      ? game.teamA.name
      : game.teamB.name
    : 'Configuração pendente';
  const serverPlayerIndex = currentSetConfig?.teams[
    gameState.currentServerTeam === 'A' ? 'teamA' : 'teamB'
  ]?.jerseyAssignment[String(gameState.currentServerPlayer)];
  const serverPlayerName = typeof serverPlayerIndex === 'number'
    ? getPlayersByTeam(gameState.currentServerTeam)[serverPlayerIndex]?.name?.trim()
    : '';
  const serverPlayerDisplay = isCurrentSetConfigured
    ? serverPlayerName
      ? `${gameState.currentServerPlayer} - ${serverPlayerName}`
      : gameState.currentServerPlayer
    : '-';
  const leftTeamColorClass = leftTeam === 'A' ? 'bg-team-a' : 'bg-team-b';
  const rightTeamColorClass = rightTeam === 'A' ? 'bg-team-a' : 'bg-team-b';
  const leftScoreButtonVariant = leftTeam === 'A' ? 'team' : 'teamB';
  const rightScoreButtonVariant = rightTeam === 'A' ? 'team' : 'teamB';
  const leftHasPossession = isCurrentSetConfigured && gameState.possession === leftTeam;
  const rightHasPossession = isCurrentSetConfigured && gameState.possession === rightTeam;
  const leftIsServing = isCurrentSetConfigured && gameState.currentServerTeam === leftTeam;
  const rightIsServing = isCurrentSetConfigured && gameState.currentServerTeam === rightTeam;
  const possessionGlow = 'shadow-[0_0_35px_rgba(250,204,21,0.4)]';
  const possessionTeamName = isCurrentSetConfigured
    ? gameState.possession === 'A'
      ? game.teamA.name
      : game.teamB.name
    : 'Configuração pendente';
  const playersTeamA = getPlayersByTeam('A');
  const playersTeamB = getPlayersByTeam('B');
  const jerseyNumbersA = getDefaultServiceOrder('A');
  const jerseyNumbersB = getDefaultServiceOrder('B');
  const servicePositionsA = jerseyNumbersA;
  const servicePositionsB = jerseyNumbersB;
  const secondTeamForChoices = firstChoiceTeamState === 'A' ? 'B' : 'A';
  const firstChoiceTeamName = firstChoiceTeamState === 'A' ? game.teamA.name : game.teamB.name;
  const secondChoiceTeamName = secondTeamForChoices === 'A' ? game.teamA.name : game.teamB.name;
  const sideChoiceTeamForDisplay = firstChoiceOption === 'side' ? firstChoiceTeamState : secondTeamForChoices;
  const sideChoiceTeamName = sideChoiceTeamForDisplay === 'A' ? game.teamA.name : game.teamB.name;
  const totalSteps = setConfigSteps.length;
  const safeStepIndex = totalSteps ? Math.min(setConfigStep, totalSteps - 1) : 0;
  const isLastStep = totalSteps ? safeStepIndex === totalSteps - 1 : true;
  
  // Helper para retornar o termo correto baseado na modalidade
  const getTeamTerm = () => game.modality === 'dupla' ? 'dupla' : 'equipe';
  const getTeamTermCapitalized = () => game.modality === 'dupla' ? 'Dupla' : 'Equipe';
  
  const questionTitle = currentConfigStep
    ? (() => {
        switch (currentConfigStep) {
          case 'jersey':
            return `Numeração das ${getTeamTerm()}s`;
          case 'coin':
            return 'Quem venceu o cara ou coroa?';
          case 'firstChoice':
            return `Escolha da ${getTeamTerm()} vencedora`;
          case 'secondChoice':
            return `Escolha da ${getTeamTerm()} perdedora`;
          case 'serviceOrderA':
            return `Ordem de saque - ${game.teamA.name}`;
          case 'serviceOrderB':
            return `Ordem de saque - ${game.teamB.name}`;
          default:
            return '';
        }
      })()
    : '';

  const renderServiceOrderStep = (teamKey: 'A' | 'B') => {
    const teamName = teamKey === 'A' ? game.teamA.name : game.teamB.name;
    const positions = teamKey === 'A' ? servicePositionsA : servicePositionsB;
    const currentOrder = teamSetupForm[teamKey].serviceOrder.length
      ? teamSetupForm[teamKey].serviceOrder
      : positions;

    if (positions.length === 2) {
      const forwardOrder = [...positions];
      const reverseOrder = [...positions].reverse();
      const orderOptions = [forwardOrder, reverseOrder];

      return (
        <div className="space-y-4">
          <p className="text-sm font-semibold text-slate-200/90">
            Escolha a sequência de sacadores para {teamName}. A ordem será utilizada sempre que a {getTeamTerm()} recuperar o saque.
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            {orderOptions.map((order, index) => {
              const isActive = order.every((value, positionIndex) => currentOrder[positionIndex] === value);
              const label = order.join(', ');
              const description = order
                .map(number => `Jogador nº ${number} (${getPlayerNameByJersey(teamKey, number)})`)
                .join(' → ');

              return (
                <Button
                  key={`${teamKey}-order-option-${index}`}
                  variant="outline"
                  className={`h-full min-w-0 whitespace-normal break-words rounded-2xl border-slate-400/40 p-4 text-left transition ${
                    isActive
                      ? 'bg-white text-slate-900 hover:bg-white/90'
                      : 'bg-slate-600/40 text-white hover:bg-slate-600/60 border-slate-400/50'
                  }`}
                  onClick={() => handleServiceOrderPreset(teamKey, order)}
                >
                  <span className="text-lg font-extrabold">{label}</span>
                  <span className="mt-2 block break-words text-xs font-semibold leading-relaxed opacity-80">{description}</span>
                </Button>
              );
            })}
          </div>
        </div>
      );
    }

    return (
      <div className="space-y-3">
        <p className="text-sm font-semibold text-slate-200/90">
          Defina a sequência de sacadores para {teamName}. A ordem será utilizada sempre que a equipe recuperar o saque.
        </p>
        {positions.map((_, index) => {
          const currentValue = teamSetupForm[teamKey].serviceOrder[index] ?? positions[index];
          return (
            <div key={`${teamKey}-service-${index}`} className="space-y-1">
              <Label className="text-xs font-semibold text-slate-200/90">{index + 1}º sacador</Label>
              <Select
                value={currentValue ? String(currentValue) : undefined}
                onValueChange={val => handleServiceOrderChange(teamKey, index, Number(val))}
              >
                <SelectTrigger className="border border-slate-400/50 bg-slate-600/60 text-white hover:bg-slate-600/80 focus:ring-slate-300/70">
                  <SelectValue placeholder="Selecione o atleta" />
                </SelectTrigger>
                <SelectContent className="bg-slate-800/95 text-white border-slate-400/50 backdrop-blur-xl">
                  {positions.map(number => (
                    <SelectItem key={`${teamKey}-order-${number}`} value={String(number)} className="focus:bg-slate-600/60">
                      Jogador nº {number} ({getPlayerNameByJersey(teamKey, number)})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          );
        })}
      </div>
    );
  };

  const renderStepContent = () => {
    if (!currentConfigStep) {
      return null;
    }

    switch (currentConfigStep) {
      case 'jersey':
        return (
          <div className="space-y-4">
            <p className="text-sm font-semibold text-slate-200/90">
              Defina a numeração dos jogadores de cada {getTeamTerm()} para liberar os próximos passos do set.
            </p>
            <div className="grid gap-4 md:grid-cols-2">
              {(['A', 'B'] as const).map(teamKey => {
                const teamName = teamKey === 'A' ? game.teamA.name : game.teamB.name;
                const jerseyNumbers = teamKey === 'A' ? jerseyNumbersA : jerseyNumbersB;
                const players = teamKey === 'A' ? playersTeamA : playersTeamB;
                return (
                  <div key={teamKey} className="space-y-3">
                    <h4 className="text-sm font-semibold text-white">{teamName}</h4>
                    <div className="space-y-3">
                      {jerseyNumbers.map(number => {
                        const value = teamSetupForm[teamKey].jerseyAssignment[String(number)];
                        return (
                          <div key={`${teamKey}-jersey-${number}`} className="space-y-1">
                            <Label className="text-xs font-semibold text-slate-200/90">Jogador número {number}</Label>
                            <Select
                              value={typeof value === 'number' ? String(value) : undefined}
                              onValueChange={val => handleJerseyAssignmentChange(teamKey, number, Number(val))}
                            >
                              <SelectTrigger className="border border-slate-400/50 bg-slate-600/60 text-white hover:bg-slate-600/80 focus:ring-slate-300/70">
                                <SelectValue placeholder="Selecione um atleta" />
                              </SelectTrigger>
                              <SelectContent className="bg-slate-800/95 text-white border-slate-400/50 backdrop-blur-xl">
                                {players.map((player, index) => (
                                  <SelectItem key={`${teamKey}-player-${index}-${player.number}`} value={String(index)} className="focus:bg-slate-600/60">
                                    {player.name}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );
      case 'coin':
        return (
          <div className="space-y-4">
            {requiresCoinToss ? (
              <div className="space-y-2">
                <Label className="text-xs font-semibold text-slate-200/90">Quem venceu o cara ou coroa?</Label>
                <Select
                  value={coinWinnerSelection ?? undefined}
                  onValueChange={val => handleCoinWinnerChange(val as 'A' | 'B')}
                >
                  <SelectTrigger className="border border-slate-400/50 bg-slate-600/60 text-white hover:bg-slate-600/80 focus:ring-slate-300/70">
                    <SelectValue placeholder={`Selecione a ${getTeamTerm()} vencedora`} />
                  </SelectTrigger>
                  <SelectContent className="bg-slate-800/95 text-white border-slate-400/50 backdrop-blur-xl">
                    <SelectItem value="A" className="focus:bg-slate-600/60">{game.teamA.name}</SelectItem>
                    <SelectItem value="B" className="focus:bg-slate-600/60">{game.teamB.name}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            ) : (
              <p className="rounded-xl bg-slate-700/40 border border-slate-400/40 px-4 py-3 text-sm font-semibold text-slate-200/90">
                A {getTeamTerm()} {firstChoiceTeamName} inicia as escolhas por ter perdido o sorteio anterior.
              </p>
            )}
          </div>
        );
      case 'firstChoice':
        return (
          <div className="space-y-4">
            {!requiresCoinToss && previousCoinLoser && (
              <p className="rounded-xl bg-slate-700/40 border border-slate-400/40 px-4 py-3 text-sm font-semibold text-slate-200/90">
                A {getTeamTerm()} {previousCoinLoser === 'A' ? game.teamA.name : game.teamB.name} inicia as escolhas por ter perdido o sorteio anterior.
              </p>
            )}
            <div className="space-y-2">
              <Label className="text-xs font-semibold text-slate-200/90">
                Escolha da {getTeamTerm()} vencedora ({firstChoiceTeamName})
              </Label>
              <Select value={firstChoiceOption} onValueChange={val => handleFirstChoiceOptionChange(val as CoinChoice)}>
                <SelectTrigger className="border border-slate-400/50 bg-slate-600/60 text-white hover:bg-slate-600/80 focus:ring-slate-300/70">
                  <SelectValue placeholder="Selecione a opção" />
                </SelectTrigger>
                <SelectContent className="bg-slate-800/95 text-white border-slate-400/50 backdrop-blur-xl">
                  <SelectItem value="serve" className="focus:bg-slate-600/60">Sacar primeiro</SelectItem>
                  <SelectItem value="receive" className="focus:bg-slate-600/60">Receber primeiro</SelectItem>
                  <SelectItem value="side" className="focus:bg-slate-600/60">Escolher lado da quadra</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {firstChoiceOption === 'side' && (
              <div className="space-y-2">
                <Label className="text-xs font-semibold text-slate-200/90">
                  Qual lado {firstChoiceTeamName} escolhe?
                </Label>
                <Select
                  value={sideSelections[firstChoiceTeamState] ?? undefined}
                  onValueChange={val => handleSideSelectionChange(firstChoiceTeamState, val as CourtSide)}
                >
                  <SelectTrigger className="border border-slate-400/50 bg-slate-600/60 text-white hover:bg-slate-600/80 focus:ring-slate-300/70">
                    <SelectValue placeholder="Selecione o lado" />
                  </SelectTrigger>
                  <SelectContent className="bg-slate-800/95 text-white border-slate-400/50 backdrop-blur-xl">
                    <SelectItem value="left" className="focus:bg-slate-600/60">Lado esquerdo</SelectItem>
                    <SelectItem value="right" className="focus:bg-slate-600/60">Lado direito</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>
        );
      case 'secondChoice':
        return firstChoiceOption === 'side' ? (
          <div className="space-y-2">
            <Label className="text-xs font-semibold text-slate-200/90">
              Escolha da {getTeamTerm()} {secondChoiceTeamName}
            </Label>
            <Select
              value={secondChoiceServeDecision ?? undefined}
              onValueChange={val => handleSecondChoiceDecisionChange(val as 'serve' | 'receive')}
            >
              <SelectTrigger className="border border-slate-400/50 bg-slate-600/60 text-white hover:bg-slate-600/80 focus:ring-slate-300/70">
                <SelectValue placeholder="Selecione a opção" />
              </SelectTrigger>
              <SelectContent className="bg-slate-800/95 text-white border-slate-400/50 backdrop-blur-xl">
                <SelectItem value="serve" className="focus:bg-slate-600/60">Sacar primeiro</SelectItem>
                <SelectItem value="receive" className="focus:bg-slate-600/60">Receber primeiro</SelectItem>
              </SelectContent>
            </Select>
          </div>
        ) : (
          <div className="space-y-2">
            <Label className="text-xs font-semibold text-slate-200/90">
              Lado escolhido por {secondChoiceTeamName}
            </Label>
            <Select
              value={sideSelections[secondTeamForChoices] ?? undefined}
              onValueChange={val => handleSideSelectionChange(secondTeamForChoices, val as CourtSide)}
            >
              <SelectTrigger className="border border-slate-400/50 bg-slate-600/60 text-white hover:bg-slate-600/80 focus:ring-slate-300/70">
                <SelectValue placeholder="Selecione o lado" />
              </SelectTrigger>
              <SelectContent className="bg-slate-800/95 text-white border-slate-400/50 backdrop-blur-xl">
                <SelectItem value="left" className="focus:bg-slate-600/60">Lado esquerdo</SelectItem>
                <SelectItem value="right" className="focus:bg-slate-600/60">Lado direito</SelectItem>
              </SelectContent>
            </Select>
          </div>
        );
      case 'serviceOrderA':
        return renderServiceOrderStep('A');
      case 'serviceOrderB':
        return renderServiceOrderStep('B');
      default:
        return null;
    }
  };

  const coinFaceToShow = (coinResult ?? 'heads') as CoinSide;
  const gameIsEnded = gameState.isGameEnded;
  const setConfigButtonLabel = isCurrentSetConfigured
    ? 'Editar início'
    : isFirstSet
      ? 'Início da partida'
      : 'Configurar início do set';
  
  // Verificar se há pontos marcados no set atual
  const currentSetScoreA = gameState.scores.teamA[currentSetIndex] ?? 0;
  const currentSetScoreB = gameState.scores.teamB[currentSetIndex] ?? 0;
  const hasPointsScored = currentSetScoreA > 0 || currentSetScoreB > 0;
  const timeoutLabelA = getTimeoutLabel('A');
  const timeoutLabelB = getTimeoutLabel('B');
  const mobileControlButtons = [
    {
      icon: RotateCcw,
      label: 'Desfazer',
      onClick: () => void undoLastAction(),
      disabled: gameHistory.length === 0 || gameIsEnded,
    },
    {
      icon: Pause,
      label: timeoutLabelA,
      onClick: () => void startTimeout('team', 'A'),
      disabled: !!gameState?.activeTimer || gameIsEnded || !isCurrentSetConfigured,
    },
    {
      icon: Pause,
      label: timeoutLabelB,
      onClick: () => void startTimeout('team', 'B'),
      disabled: !!gameState?.activeTimer || gameIsEnded || !isCurrentSetConfigured,
    },
    {
      icon: Stethoscope,
      label: 'Tempo Médico',
      onClick: () => void startTimeout('medical'),
      disabled: !!gameState?.activeTimer || gameIsEnded || !isCurrentSetConfigured,
    },
    {
      icon: Square,
      label: 'Encerrar Tempo',
      onClick: () => {
        if (gameState?.activeTimer) {
          void finalizeTimeout(gameState.activeTimer);
        }
      },
      disabled: !gameState?.activeTimer || gameIsEnded,
    },
    {
      icon: ArrowLeftRight,
      label: 'Trocar Posse',
      onClick: () => void switchServerTeam(),
      disabled: gameIsEnded || !isCurrentSetConfigured,
    },
    {
      icon: UserCheck,
      label: 'Trocar Sacador',
      onClick: () => void changeCurrentServer(),
      disabled: gameIsEnded || !isCurrentSetConfigured,
    },
    {
      icon: Coins,
      label: 'Sorteio',
      onClick: () => {
        resetCoinState();
        setCoinDialogOpen(true);
      },
      disabled: gameIsEnded,
    },
    {
      icon: ArrowLeftRight,
      label: 'Trocar Lado',
      onClick: () => void switchCourtSides(),
      disabled: gameIsEnded || !isCurrentSetConfigured,
    }
  ];

  return (
    <div className="min-h-screen bg-gradient-ocean text-white">
      <div className="container mx-auto max-w-7xl px-4 py-8 space-y-8">
        {/* Header */}
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                className="w-fit bg-amber-400 text-slate-900 font-semibold border-transparent hover:bg-amber-300 md:border-white/30 md:bg-transparent md:text-white md:hover:bg-white/20"
                onClick={() => navigate(isPublicCasual ? '/avulsos' : -1)}
              >
                <ArrowLeft className="mr-2 h-4 w-4" />
                Voltar
              </Button>
              <Button
                variant="outline"
                className={cn(
                  'w-fit border-transparent bg-white/15 text-white font-semibold hover:bg-white/25 md:bg-amber-400 md:text-slate-900 md:hover:bg-amber-300',
                  !isCurrentSetConfigured && 'animate-pulse'
                )}
                onClick={async () => {
                  // Abrir o modal imediatamente, sem esperar refreshTeamNames
                  setSetConfigDialogOpen(true);
                  
                  // Atualizar nomes das equipes em background (não bloqueia o modal)
                  try {
                    await refreshTeamNames();
                  } catch (error) {
                    // Erro não crítico, não bloquear a funcionalidade
                  }
                }}
                disabled={gameIsEnded || (isCurrentSetConfigured && hasPointsScored)}
              >
                {setConfigButtonLabel}
              </Button>
              {isPublicCasual && publicClock && (
                <div className="md:hidden ml-auto rounded-md bg-black/35 px-3 py-1 font-mono text-lg tabular-nums">
                  {formatMatchClock(liveElapsedSec(publicClock, Date.now() + clockTick * 0))}
                </div>
              )}
            </div>
            <div className="hidden md:flex md:flex-col md:items-end md:gap-1">
              {isPublicCasual && publicClock && (
                <div className="rounded-md bg-black/35 px-3 py-1 font-mono text-xl tabular-nums tracking-wide">
                  {formatMatchClock(liveElapsedSec(publicClock, Date.now() + clockTick * 0))}
                </div>
              )}
              <h1 className="text-3xl font-bold">{game.title}</h1>
              <p className="text-white/70">{game.category} • {game.modality} • {game.format}</p>
              {game.notes && <p className="text-white/60 text-sm">{game.notes}</p>}
            </div>
          </div>
          {gameIsEnded && (
            <Alert className="border-emerald-300/50 bg-emerald-500/10 text-emerald-100">
              <AlertTitle>Partida finalizada</AlertTitle>
              <AlertDescription className="space-y-3">
                Os controles foram bloqueados e a partida está encerrada. Revise os resultados acima.
                {isPublicCasual && (
                  <a
                    className="inline-flex"
                    href={`https://wa.me/?text=${encodeURIComponent(beachWhatsappTextFromGame(game, gameState, game.notes?.replace('Árbitro: ', '')))}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <Button className="bg-emerald-500 hover:bg-emerald-600 text-white">Compartilhar no WhatsApp</Button>
                  </a>
                )}
              </AlertDescription>
            </Alert>
          )}
          <div className="hidden flex-wrap gap-3 text-xs sm:text-sm text-white/80 md:flex">
            <Badge variant="outline" className="border-white/30 bg-white/10 text-white">
              Set atual: {gameState.currentSet}
            </Badge>
            <Badge variant="outline" className="border-white/30 bg-white/10 text-white">
              Parcial de sets {gameState.setsWon.teamA} - {gameState.setsWon.teamB}
            </Badge>
            <Badge variant="outline" className="border-white/30 bg-white/10 text-white">
              Sacando: {serverTeamName} ({serverPlayerDisplay})
            </Badge>
            <Badge variant="outline" className="border-white/30 bg-white/10 text-white">
              Posse: {possessionTeamName}
            </Badge>
            {!isCurrentSetConfigured && (
              <Badge variant="destructive" className="bg-amber-500 text-slate-900 border-transparent">
                Início do set pendente
              </Badge>
            )}
          </div>
        </div>

        {/* Mobile Scoreboard */}
        <div className="space-y-4 md:hidden">
          <div className="overflow-hidden rounded-3xl border border-white/20 text-white shadow-scoreboard">
            <div className="grid grid-cols-2">
              <div
                className={cn(
                  'flex flex-col items-center justify-center gap-3 p-4 text-center',
                  leftTeamColorClass,
                  leftHasPossession && possessionGlow
                )}
              >
                <h2 className="text-sm font-semibold uppercase tracking-wide text-white/90">{leftTeamName}</h2>
                <div className="text-5xl font-black">
                  {leftTeam === 'A' ? scoreA : scoreB}
                </div>
                <div className="flex flex-wrap justify-center gap-2">
                  {leftTeamScores.map((setScore, index) => (
                    <Badge
                      key={index}
                      variant="outline"
                      className="border-white/40 bg-white/20 text-white"
                    >
                      {setScore}
                    </Badge>
                  ))}
                </div>
                {leftIsServing && (
                  <Badge className="border border-amber-200/80 bg-amber-300/35 px-3 py-1 text-base font-extrabold text-amber-50 shadow-[0_0_22px_rgba(252,211,77,0.55)]">
                    <CircleDot className="mr-1 h-4 w-4" />
                    Sacando ({serverPlayerDisplay})
                  </Badge>
                )}
              </div>
              <div
                className={cn(
                  'flex flex-col items-center justify-center gap-3 p-4 text-center',
                  rightTeamColorClass,
                  rightHasPossession && possessionGlow
                )}
              >
                <h2 className="text-sm font-semibold uppercase tracking-wide text-white/90">{rightTeamName}</h2>
                <div className="text-5xl font-black">
                  {rightTeam === 'A' ? scoreA : scoreB}
                </div>
                <div className="flex flex-wrap justify-center gap-2">
                  {rightTeamScores.map((setScore, index) => (
                    <Badge
                      key={index}
                      variant="outline"
                      className="border-white/40 bg-white/20 text-white"
                    >
                      {setScore}
                    </Badge>
                  ))}
                </div>
                {rightIsServing && (
                  <Badge className="border border-amber-200/80 bg-amber-300/35 px-3 py-1 text-base font-extrabold text-amber-50 shadow-[0_0_22px_rgba(252,211,77,0.55)]">
                    <CircleDot className="mr-1 h-4 w-4" />
                    Sacando ({serverPlayerDisplay})
                  </Badge>
                )}
              </div>
            </div>
            <div className="space-y-2 bg-slate-900/80 px-4 py-3 text-center text-sm text-white/80">
              <div className="text-base font-semibold text-white">Set {gameState.currentSet}</div>
              <div>Sets: {gameState.setsWon.teamA} - {gameState.setsWon.teamB}</div>
              {timer !== null && (
                <div className="mx-auto flex w-full max-w-[200px] items-center justify-center gap-2 rounded-full border border-amber-200/60 bg-amber-200/10 px-3 py-1 text-base font-semibold text-amber-100 shadow-inner">
                  <Clock className="h-4 w-4" />
                  {formatTime(timer)}
                </div>
              )}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <ScoreButton
              variant={leftScoreButtonVariant}
              size="score"
              onClick={() => {
                if (timer !== null || gameIsEnded || !isCurrentSetConfigured) return;
                if (game?.hasStatistics === false) {
                  void addPoint(leftTeam);
                  return;
                }
                setShowPointCategories(leftTeam);
              }}
              disabled={timer !== null || gameIsEnded || !isCurrentSetConfigured}
              className="h-20 w-full text-4xl"
            >
              <Plus size={24} />
            </ScoreButton>
            <ScoreButton
              variant={rightScoreButtonVariant}
              size="score"
              onClick={() => {
                if (timer !== null || gameIsEnded || !isCurrentSetConfigured) return;
                if (game?.hasStatistics === false) {
                  void addPoint(rightTeam);
                  return;
                }
                setShowPointCategories(rightTeam);
              }}
              disabled={timer !== null || gameIsEnded || !isCurrentSetConfigured}
              className="h-20 w-full text-4xl"
            >
              <Plus size={24} />
            </ScoreButton>
          </div>
          <div className="grid grid-cols-3 gap-3">
            {mobileControlButtons.map(({ icon: Icon, label, onClick, disabled }) => (
              <Button
                key={label}
                variant="outline"
                className="h-24 flex flex-col items-center justify-center gap-2 rounded-xl border-white/30 bg-white/10 text-center text-xs font-semibold text-white hover:bg-white/20"
                onClick={onClick}
                disabled={disabled}
              >
                <Icon className="h-5 w-5" />
                <span className="leading-tight">{label}</span>
              </Button>
            ))}
          </div>
        </div>

        {/* Main Scoreboard */}
        <Card className="hidden border-none bg-transparent shadow-none backdrop-blur-xl md:block">
          <CardContent className="p-0">
            <div className="grid overflow-hidden rounded-3xl border border-white/20 text-white shadow-scoreboard md:grid-cols-[1fr_minmax(0,260px)_1fr]">
              <div
                className={cn(
                  'flex flex-col items-center justify-center gap-5 p-8 text-center',
                  leftTeamColorClass,
                  leftHasPossession && possessionGlow
                )}
              >
                <h2 className="text-3xl font-semibold text-white/90">{leftTeamName}</h2>
                <div className="text-7xl sm:text-8xl font-extrabold">
                  {leftTeam === 'A' ? scoreA : scoreB}
                </div>
                <div className="flex flex-wrap justify-center gap-2">
                  {leftTeamScores.map((setScore, index) => (
                    <Badge
                      key={index}
                      variant="outline"
                      className="border-white/40 bg-white/20 text-white"
                    >
                      {setScore}
                    </Badge>
                  ))}
                </div>
                {isCurrentSetConfigured && gameState.currentServerTeam === leftTeam && (
                  <Badge className="border border-white/40 bg-white/25 text-white">
                    <Zap className="mr-1 h-4 w-4" />
                    Sacando ({serverPlayerDisplay})
                  </Badge>
                )}
              </div>
              <div className="flex flex-col items-center justify-center gap-4 bg-slate-900/80 px-8 py-6 text-center text-white/80">
                <div className="text-lg font-semibold text-white">Set {gameState.currentSet}</div>
                <div className="text-sm">Sets: {gameState.setsWon.teamA} - {gameState.setsWon.teamB}</div>
                {timer !== null && (
                  <div className="flex items-center gap-2 rounded-full border border-amber-200/60 bg-amber-200/10 px-5 py-2 text-lg font-semibold text-amber-100 shadow-inner">
                    <Clock className="h-5 w-5" />
                    {formatTime(timer)}
                  </div>
                )}
                <div className="space-y-1 text-sm text-amber-200">
                  <div className="flex items-center justify-center gap-2">
                    <Zap className="h-4 w-4" />
                    Sacando: {serverTeamName} ({serverPlayerDisplay})
                  </div>
                  <div className="flex items-center justify-center gap-2">
                    <ArrowLeftRight className="h-4 w-4" />
                    Posse: {possessionTeamName}
                  </div>
                </div>
              </div>
              <div
                className={cn(
                  'flex flex-col items-center justify-center gap-5 p-8 text-center',
                  rightTeamColorClass,
                  rightHasPossession && possessionGlow
                )}
              >
                <h2 className="text-3xl font-semibold text-white/90">{rightTeamName}</h2>
                <div className="text-7xl sm:text-8xl font-extrabold">
                  {rightTeam === 'A' ? scoreA : scoreB}
                </div>
                <div className="flex flex-wrap justify-center gap-2">
                  {rightTeamScores.map((setScore, index) => (
                    <Badge
                      key={index}
                      variant="outline"
                      className="border-white/40 bg-white/20 text-white"
                    >
                      {setScore}
                    </Badge>
                  ))}
                </div>
                {isCurrentSetConfigured && gameState.currentServerTeam === rightTeam && (
                  <Badge className="border border-white/40 bg-white/25 text-white">
                    <Zap className="mr-1 h-4 w-4" />
                    Sacando ({serverPlayerDisplay})
                  </Badge>
                )}
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Control Panel */}
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
          {/* Scoring Controls */}
          <Card className="hidden bg-white/10 border border-white/20 text-white backdrop-blur-lg md:block xl:col-span-7">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-lg sm:text-xl">
                <Trophy size={20} />
                Controle de Pontos
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-3">
                  <h4 className="text-lg font-semibold text-white/90">{leftTeamName}</h4>
                  <ScoreButton
                    variant={leftScoreButtonVariant}
                    size="score"
                    onClick={() => {
                      if (timer !== null || gameIsEnded || !isCurrentSetConfigured) return;
                      if (game?.hasStatistics === false) {
                        void addPoint(leftTeam);
                        return;
                      }
                      setShowPointCategories(leftTeam);
                    }}
                    disabled={timer !== null || gameIsEnded || !isCurrentSetConfigured}
                    className="h-28 w-full text-5xl"
                  >
                    <Plus size={28} />
                  </ScoreButton>
                </div>
                <div className="space-y-3">
                  <h4 className="text-lg font-semibold text-white/90">{rightTeamName}</h4>
                  <ScoreButton
                    variant={rightScoreButtonVariant}
                    size="score"
                    onClick={() => {
                      if (timer !== null || gameIsEnded || !isCurrentSetConfigured) return;
                      if (game?.hasStatistics === false) {
                        void addPoint(rightTeam);
                        return;
                      }
                      setShowPointCategories(rightTeam);
                    }}
                    disabled={timer !== null || gameIsEnded || !isCurrentSetConfigured}
                    className="h-28 w-full text-5xl"
                  >
                    <Plus size={28} />
                  </ScoreButton>
                </div>
              </div>
              <div className="rounded-xl border border-white/10 bg-white/5 p-4 text-sm text-white/80">
                <p className="font-semibold text-white">Histórico rápido</p>
                <p>Desfazer últimas ações disponíveis: {gameHistory.length}</p>
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-3 border-transparent bg-white/25 text-white font-semibold hover:bg-white/35 disabled:opacity-60"
                  onClick={() => void undoLastAction()}
                  disabled={gameHistory.length === 0 || gameIsEnded}
                >
                  <RotateCcw className="mr-2 h-4 w-4" />
                  Desfazer
                </Button>
              </div>
            </CardContent>
          </Card>

          {/* Timeouts & Controles */}
          <Card className="hidden bg-white/10 border border-white/20 text-white backdrop-blur-lg md:block xl:col-span-3">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-lg sm:text-xl">
                <Clock size={20} />
                Timeouts & Controles
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <Button
                  variant="outline"
                  className="border-transparent bg-white/25 text-white font-semibold hover:bg-white/35 disabled:opacity-60"
                  onClick={() => void startTimeout('team', 'A')}
                  disabled={!!gameState?.activeTimer || gameIsEnded}
                >
                  <Clock className="mr-2 h-4 w-4" />
                  {timeoutLabelA}
                </Button>
                <Button
                  variant="outline"
                  className="border-transparent bg-white/25 text-white font-semibold hover:bg-white/35 disabled:opacity-60"
                  onClick={() => void startTimeout('team', 'B')}
                  disabled={!!gameState?.activeTimer || gameIsEnded}
                >
                  <Clock className="mr-2 h-4 w-4" />
                  {timeoutLabelB}
                </Button>
              </div>
              <Button
                variant="outline"
                className="w-full border-transparent bg-white/25 text-white font-semibold hover:bg-white/35 disabled:opacity-60"
                onClick={() => void startTimeout('technical')}
                disabled={!!gameState?.activeTimer || gameIsEnded}
              >
                Tempo Técnico
              </Button>
              <Button
                variant="outline"
                className="w-full border-transparent bg-white/25 text-white font-semibold hover:bg-white/35 disabled:opacity-60"
                onClick={() => void startTimeout('medical')}
                disabled={!!gameState?.activeTimer || gameIsEnded}
              >
                Tempo Médico (5min)
              </Button>
              <Button
                variant="outline"
                className="w-full border-transparent bg-white/25 text-white font-semibold hover:bg-white/35 disabled:opacity-60"
                onClick={() => {
                  if (gameState?.activeTimer) {
                    void finalizeTimeout(gameState.activeTimer);
                  }
                }}
                disabled={!gameState?.activeTimer}
              >
                <Square className="mr-2 h-4 w-4" />
                Encerrar Tempo
              </Button>
              <Button
                variant="outline"
                className="w-full border-transparent bg-amber-300 text-slate-900 font-semibold hover:bg-amber-200"
                onClick={() => {
                  resetCoinState();
                  setCoinDialogOpen(true);
                }}
              >
                <Coins className="mr-2 h-4 w-4" />
                Sorteio
              </Button>
              <div className="space-y-3 border-t border-white/10 pt-3">
                <div className="text-sm font-medium text-white/80">Controles de Override:</div>
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full border-transparent bg-white/25 text-white font-semibold hover:bg-white/35"
                  onClick={() => void switchServerTeam()}
                  disabled={gameIsEnded || !isCurrentSetConfigured}
                >
                  <ArrowLeftRight className="mr-2 h-4 w-4" />
                  Trocar Posse ({gameState.currentServerTeam === 'A' ? 'B' : 'A'})
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full border-transparent bg-white/25 text-white font-semibold hover:bg-white/35"
                  onClick={() => void changeCurrentServer()}
                  disabled={gameIsEnded || !isCurrentSetConfigured}
                >
                  <UserCheck className="mr-2 h-4 w-4" />
                  {isCurrentSetConfigured
                    ? `Próximo Sacador (${gameState.currentServerTeam} - ${((gameState.currentServerPlayer % getDefaultServiceOrder(gameState.currentServerTeam).length) + 1)})`
                    : 'Próximo Sacador (definir início)'}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full border-transparent bg-white/25 text-white font-semibold hover:bg-white/35"
                  onClick={() => void switchCourtSides()}
                  disabled={gameIsEnded || !isCurrentSetConfigured}
                >
                  <ArrowLeftRight className="mr-2 h-4 w-4" />
                  Trocar Lado da Quadra
                </Button>
              </div>
            </CardContent>
          </Card>

          {/* Game Info */}
          <Card className="hidden bg-white/10 border border-white/20 text-white backdrop-blur-lg md:block xl:col-span-2">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-lg sm:text-xl">
                <Users size={20} />
                Informações do Jogo
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4 text-xs sm:text-sm text-white/80">
              <div className="flex justify-between">
                <span>Formato:</span>
                <span className="font-medium text-white">{game.format}</span>
              </div>
              <div className="flex justify-between">
                <span>Vantagem 2 pontos:</span>
                <span className="font-medium text-white">{game.needTwoPointLead ? 'Sim' : 'Não'}</span>
              </div>
              <div className="flex justify-between">
                <span>Troca aos:</span>
                <span className="font-medium text-white">{game.sideSwitchSum[currentSetIndex]} pontos</span>
              </div>
              <div className="flex justify-between">
                <span>Timeouts por set:</span>
                <span className="font-medium text-white">{game.teamTimeoutsPerSet}</span>
              </div>
              <div className="flex justify-between">
                <span>Modo da moeda:</span>
                <span className="font-medium text-white">{game.coinTossMode === 'initialThenAlternate' ? 'Inicial e alternado' : game.coinTossMode}</span>
              </div>
            </CardContent>
          </Card>

        </div>

        <Dialog
          open={setConfigDialogOpen}
          onOpenChange={open => {
            setSetConfigDialogOpen(open);
            if (!open) {
              setSetConfigStep(0);
            }
          }}
        >
          <DialogContent
            className="w-[92vw] max-w-3xl md:w-[85vw] lg:max-w-4xl xl:max-w-5xl max-h-[85dvh] overflow-y-auto overflow-x-hidden rounded-3xl border border-slate-300/30 bg-gradient-to-br from-slate-800 via-slate-700 to-slate-800 p-5 text-white shadow-[0_40px_80px_rgba(15,23,42,0.45)] sm:p-8 backdrop-blur-xl"
          >
            <DialogHeader className="space-y-4">
              <DialogTitle className="text-xl font-extrabold text-white">
                Configurar início do set {currentSetNumber}
              </DialogTitle>
              <DialogDescription className="text-sm font-semibold text-slate-200/90">
                Defina as numerações e escolhas iniciais para liberar os controles deste set.
              </DialogDescription>
              <div className="flex flex-col gap-1 rounded-2xl bg-slate-700/40 border border-slate-400/40 p-3 text-xs font-semibold text-slate-200/90 sm:flex-row sm:items-center sm:justify-between">
                <span>Pergunta {totalSteps > 0 ? safeStepIndex + 1 : 0} de {totalSteps}</span>
                {questionTitle ? (
                  <span className="text-sm font-bold text-white sm:text-base">{questionTitle}</span>
                ) : null}
              </div>
            </DialogHeader>
            <div className="space-y-6">{renderStepContent()}</div>
            <DialogFooter className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <Button
                variant="outline"
                onClick={() => {
                  setSetConfigDialogOpen(false);
                  setSetConfigStep(0);
                }}
                className="border-slate-400/50 bg-slate-600/40 text-white hover:bg-slate-600/60 hover:border-slate-400/70"
              >
                Cancelar
              </Button>
              <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
                {safeStepIndex > 0 && (
                  <Button
                    variant="outline"
                    onClick={() => setSetConfigStep(prev => Math.max(prev - 1, 0))}
                    className="border-slate-400/50 bg-slate-600/40 text-white hover:bg-slate-600/60 hover:border-slate-400/70"
                  >
                    Voltar
                  </Button>
                )}
                {isLastStep ? (
                  <Button
                    onClick={() => void applySetConfiguration()}
                    disabled={!isSetConfigurationValid || isApplyingSetConfig}
                    className="bg-white text-slate-900 hover:bg-white/90 disabled:bg-slate-600/40 disabled:text-slate-300/60"
                  >
                    {isApplyingSetConfig ? (
                      <span className="flex items-center gap-2">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Aplicando configuração...
                      </span>
                    ) : (
                      'Aplicar configuração'
                    )}
                  </Button>
                ) : (
                  <Button
                    onClick={() => setSetConfigStep(prev => Math.min(prev + 1, totalSteps - 1))}
                    disabled={!isCurrentStepValid}
                    className="bg-white text-slate-900 hover:bg-white/90 disabled:bg-slate-600/40 disabled:text-slate-300/60"
                  >
                    Próximo
                  </Button>
                )}
              </div>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Side Switch Alert */}
        {showSideSwitchAlert && (
          <div className="fixed top-4 left-1/2 transform -translate-x-1/2 z-50">
            <Card className="bg-timeout text-white shadow-lg animate-pulse">
              <CardContent className="p-4">
                <div className="flex items-center gap-2 text-lg font-bold">
                  <Flag size={24} />
                  TROCA DE QUADRA!
                </div>
              </CardContent>
            </Card>
          </div>
        )}

        {/* Point Category Modal */}
        {showPointCategories && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
            <Card className="w-full max-w-md">
              <CardHeader>
                <CardTitle>
                  Categoria do Ponto - {showPointCategories === 'A' ? game.teamA.name : game.teamB.name}
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-2 gap-2">
                  {mainCategories.map((category) => (
                    <Button
                      key={category.value}
                      variant="outline"
                      onClick={() => handleCategorySelection(showPointCategories, category.value)}
                      className="text-left justify-start"
                    >
                      {category.label}
                    </Button>
                  ))}
                </div>
                <Button 
                  variant="outline" 
                  className="w-full mt-4"
                  onClick={() => setShowPointCategories(null)}
                >
                  Cancelar
                </Button>
              </CardContent>
            </Card>
          </div>
        )}

        <Dialog
          open={coinDialogOpen}
          onOpenChange={(open) => {
            setCoinDialogOpen(open);
            if (!open) {
              resetCoinState();
            }
          }}
        >
          <DialogContent className="bg-slate-950/95 text-white border border-white/20">
            <DialogHeader>
              <DialogTitle>Sorteio da bola</DialogTitle>
              <DialogDescription className="text-white/70">
                Simule o sorteio da bola para definir quem começa.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-6">
              <div className="flex flex-col items-center gap-5">
                <div
                  className={cn(
                    "relative flex h-48 w-48 items-center justify-center transition-transform duration-500 ease-in-out",
                    isFlippingCoin && "animate-coin-flip"
                  )}
                >
                  <img
                    src={coinFaceToShow === 'heads' ? nilsonBall : miasaBall}
                    alt={coinFaceToShow === 'heads' ? 'Bola A' : 'Bola B'}
                    className="h-full w-full object-contain drop-shadow-2xl"
                  />
                </div>
                <div className="w-full max-w-xs">
                  <Button
                    variant="outline"
                    className="w-full border-slate-400/50 bg-slate-600/60 text-white font-semibold hover:bg-slate-600/80 hover:border-slate-400/70 disabled:opacity-70"
                    disabled={isFlippingCoin}
                    onClick={handleCoinFlip}
                  >
                    Sortear Bola
                  </Button>
                </div>
              </div>
              <div className="text-center text-sm text-white/80 min-h-[1.5rem]">{coinStatusMessage}</div>
              
              {/* Prévia das duas opções */}
              <div className="pt-4 border-t border-white/20">
                <p className="text-xs text-white/60 text-center mb-3">Opções do sorteio:</p>
                <div className="flex items-center justify-center gap-6">
                  <div className="flex flex-col items-center gap-2">
                    <div className="h-16 w-16 rounded-lg bg-white/5 border border-white/20 p-2 flex items-center justify-center">
                      <img src={nilsonBall} alt="Bola A" className="h-full w-full object-contain" />
                    </div>
                    <span className="text-xs text-white/70">Bola A</span>
                  </div>
                  <span className="text-white/40">ou</span>
                  <div className="flex flex-col items-center gap-2">
                    <div className="h-16 w-16 rounded-lg bg-white/5 border border-white/20 p-2 flex items-center justify-center">
                      <img src={miasaBall} alt="Bola B" className="h-full w-full object-contain" />
                    </div>
                    <span className="text-xs text-white/70">Bola B</span>
                  </div>
                </div>
              </div>
            </div>
            <DialogFooter>
              <Button
                variant="outline"
                className="border-slate-400/50 bg-slate-600/60 text-white font-semibold hover:bg-slate-600/80 hover:border-slate-400/70"
                onClick={() => {
                  setCoinDialogOpen(false);
                  resetCoinState();
                }}
              >
                Fechar
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <ConfirmDialog
          open={Boolean(pointConfirmation)}
          onOpenChange={(open) => {
            if (!open) {
              setPointConfirmation(null);
            }
          }}
          title="Confirmar registro de ponto"
          description={pointConfirmation?.message}
          confirmText="Registrar ponto"
          cancelText="Revisar"
          onConfirm={handlePointConfirmation}
          onCancel={() => setPointConfirmation(null)}
        />

      </div>
    </div>
  );
}
