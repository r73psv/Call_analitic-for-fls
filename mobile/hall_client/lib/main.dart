import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:flutter_foreground_task/flutter_foreground_task.dart';

import 'models/client_config.dart';
import 'services/hall_foreground_service.dart';
import 'ui/setup_screen.dart';
import 'ui/status_screen.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  FlutterForegroundTask.initCommunicationPort();

  final controller = HallRecorderController();
  await controller.initialize();

  runApp(HallRecorderApp(controller: controller));
}

class HallRecorderApp extends StatefulWidget {
  final HallRecorderController controller;

  const HallRecorderApp({super.key, required this.controller});

  @override
  State<HallRecorderApp> createState() => _HallRecorderAppState();
}

class _HallRecorderAppState extends State<HallRecorderApp>
    with WidgetsBindingObserver {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _maybeResumeInForeground();
    });
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _maybeResumeInForeground();
    }
  }

  void _maybeResumeInForeground() {
    final lifecycle = WidgetsBinding.instance.lifecycleState;
    final isForeground =
        lifecycle == null || lifecycle == AppLifecycleState.resumed;
    if (isForeground && widget.controller.pendingAutoResume) {
      unawaited(widget.controller.resumeIfPendingInForeground());
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return WithForegroundTask(
      child: MaterialApp(
        title: 'Запись зала',
        debugShowCheckedModeBanner: false,
        theme: ThemeData(
          colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xFF1F4E79)),
          useMaterial3: true,
        ),
        home: AnimatedBuilder(
          animation: widget.controller,
          builder: (context, _) {
            final snap = widget.controller.snapshot;
            if (snap.state == ClientRuntimeState.unconfigured) {
              return SetupScreen(controller: widget.controller);
            }
            return StatusScreen(controller: widget.controller);
          },
        ),
      ),
    );
  }
}
