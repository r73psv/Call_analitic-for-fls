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

class HallRecorderApp extends StatelessWidget {
  final HallRecorderController controller;

  const HallRecorderApp({super.key, required this.controller});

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
          animation: controller,
          builder: (context, _) {
            final snap = controller.snapshot;
            if (snap.state == ClientRuntimeState.unconfigured) {
              return SetupScreen(controller: controller);
            }
            return StatusScreen(controller: controller);
          },
        ),
      ),
    );
  }
}
